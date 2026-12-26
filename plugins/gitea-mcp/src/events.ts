import { createHash } from "node:crypto";

type Target = { repo: string; number: number };
type Api = { instance: string; get(path: string, onHeaders?: (headers: Headers) => void): Promise<unknown> };
type Row = Record<string, unknown>;

interface PluginEvent {
  eventId: string;
  name: string;
  timestamp: string;
  data: Row;
  _meta: {
    "io.holon.inbox": {
      subject: string;
      summary: string;
      wakeClass: "immediate";
      lifecycle?: { terminal: boolean; state: string; result: string };
    };
  };
}

interface EventsPollResult {
  resultType: "complete";
  events: PluginEvent[];
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
  nextPollMs: number;
}

const ACTIVITY = "gitea.pr.activity";
const CHECKS = "gitea.pr.checks_settled";
const PAGE_SIZE = 50;
const MAX_PAGES = 10;

function digest(...parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("base64url");
}

// Keep only identities, not upstream text, in the checkpoint. The marker is
// the last delivered PR state (activity) or outcome (checks).
type Checkpoint = { v: 1; scope: string; marker: string | null; seen: string[]; sequence: number };

export class InvalidCursorError extends Error {}

function encodeCursor({ v, scope, marker, seen, sequence }: Checkpoint): string {
  // Pre-sequence v1 cursors resume at zero.
  return Buffer.from(JSON.stringify({ v, scope, marker, seen, sequence: sequence || undefined })).toString("base64url");
}

function resume(cursor: string | null, scope: string, activity: boolean): Checkpoint | null {
  if (cursor === null) return null;
  const hash = (x: unknown): x is string => typeof x === "string" && /^[\w-]{43}$/.test(x);
  try {
    if (typeof cursor !== "string" || cursor.length > 65536) throw new Error();
    const state = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (state.v !== 1 || state.scope !== scope || !(hash(state.marker) || (!activity && state.marker === null))
        || !Array.isArray(state.seen) || state.seen.length > (activity ? 2 * PAGE_SIZE * MAX_PAGES : 0)
        || !state.seen.every((id: unknown, i: number) => hash(id) && (!i || state.seen[i - 1] < id))) {
      throw new Error();
    }
    const sequence = state.sequence ?? 0;
    if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error();
    const value: Checkpoint = { v: 1, scope, marker: state.marker, seen: state.seen, sequence };
    if (encodeCursor(value) !== cursor) throw new Error();
    return value;
  } catch {
    throw new InvalidCursorError("Invalid or mismatched Gitea event cursor");
  }
}

function row(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Gitea response");
  return value as Row;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function timestamp(value: unknown): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new Error("Invalid Gitea timestamp");
  return value;
}

async function list(api: Api, path: string, mode: "comments" | "reviews" | "statuses") {
  const rows = new Map<number, Row & { id: number }>();
  let minPageSize = 1;
  for (let page = 1; page <= MAX_PAGES + 1; page++) {
    // The single-issue comments endpoint returns the entire list.
    let total: number | undefined;
    let hasNext = false;
    const items = await api.get(mode === "comments" ? path : `${path}?page=${page}&limit=${PAGE_SIZE}`, headers => {
      const count = headers.get("X-Total-Count");
      if (count !== null && /^\d+$/.test(count)) total = Number(count);
      hasNext = /;\s*rel="?next"?(?:,|$)/i.test(headers.get("Link") ?? "");
    });
    if (!Array.isArray(items)) throw new Error("Invalid Gitea page");
    if (mode === "comments") {
      if (items.length > PAGE_SIZE * MAX_PAGES) throw new Error("Gitea event scan exceeded comment limit");
    } else if (items.length > PAGE_SIZE) throw new Error("Invalid Gitea page");
    // Reviews are filtered *after* pagination. The server may clamp the
    // page size, but it is at least the largest visible page so far.
    minPageSize = Math.max(minPageSize, items.length);
    const possibleHiddenPage = mode === "reviews" && total !== undefined && page * minPageSize < total;
    if (!items.length && !hasNext && !possibleHiddenPage) return [...rows.values()];
    if (page > MAX_PAGES) break;
    for (const item of items) {
      const { id } = row(item);
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || rows.has(id)) {
        throw new Error("Invalid or repeated Gitea item ID");
      }
      rows.set(id, item);
    }
    if (mode === "comments" || (mode === "reviews" && total !== undefined && !hasNext && !possibleHiddenPage)) {
      return [...rows.values()];
    }
  }
  throw new Error("Gitea event scan exceeded page limit");
}

export async function poll(
  name: string, target: Target, cursor: string | null, maxEvents: number, api: Api,
): Promise<EventsPollResult> {
  if (name !== ACTIVITY && name !== CHECKS) throw new Error("Unknown Gitea event");
  const { repo, number } = target;
  const scope = digest(api.instance, name, repo, number);
  const previous = resume(cursor, scope, name === ACTIVITY);
  const next: Checkpoint = { v: 1, scope, marker: previous?.marker ?? null, seen: [], sequence: previous?.sequence ?? 0 };
  const root = `/repos/${repo}`;
  const pull = row(await api.get(`${root}/pulls/${number}`));
  if (pull.number !== number || (pull.state !== "open" && pull.state !== "closed") || typeof pull.merged !== "boolean") {
    throw new Error("Invalid Gitea pull request");
  }
  const closed = pull.state === "closed" || pull.merged;
  const headSha = pull.head && text(row(pull.head).sha);
  if (!closed && (typeof headSha !== "string" || !/^[a-zA-Z0-9_-]+$/.test(headSha))) {
    throw new Error("Invalid Gitea PR head");
  }
  const updatedAt = timestamp(pull.updated_at ?? pull.created_at);
  const subject = `gitea:${digest(api.instance)}:${repo}:pr:${number}`;
  const events: PluginEvent[] = [];

  function emit(id: string, at: string, data: Row, summary: string, terminal = false): void {
    events.push({
      eventId: `gitea:${scope}:${id}`, name, timestamp: at,
      data: { repo, number, isPullRequest: true, ...data },
      _meta: {
        "io.holon.inbox": {
          subject, summary: `PR #${number} ${summary}`, wakeClass: "immediate",
          ...(terminal && { lifecycle: { terminal: true, state: "closed", result: pull.merged ? "merged" : "closed" } }),
        },
      },
    });
  }

  function result(hasMore = false): EventsPollResult {
    return {
      resultType: "complete", events, cursor: encodeCursor(next),
      truncated: hasMore, hasMore, nextPollMs: hasMore ? 0 : 30000,
    };
  }

  // A marker can recur after a force-push. Count only emitted transitions,
  // not polls or deferred snapshots, so replay from the same cursor is stable.
  function transitionId(action: string, marker: string): string {
    if (next.sequence === Number.MAX_SAFE_INTEGER) throw new InvalidCursorError("Gitea sequence exhausted");
    next.marker = marker;
    next.sequence++;
    return digest(action, marker, next.sequence);
  }

  const closedAt = text(pull.merged_at) ?? text(pull.closed_at);
  const marker = closed ? digest("closed", pull.merged, closedAt) : digest("open", headSha);
  function snapshot(): void {
    const action = !previous && name === ACTIVITY ? "observed" : closed ? "closed" : "synchronize";
    emit(transitionId(action, marker), closed && closedAt ? timestamp(closedAt) : updatedAt, {
      eventType: "PullRequestEvent", action, state: pull.state, merged: pull.merged, headSha,
      title: text(pull.title), url: text(pull.html_url), updatedAt, closedAt,
    }, pull.merged ? "merged" : closed ? "closed" : action, closed);
  }

  if (name === CHECKS) {
    if (closed) {
      if (previous?.marker !== marker) snapshot();
      return result();
    }
    const statuses = await list(api, `${root}/statuses/${headSha}`, "statuses");
    const current = new Map<string, { id: number; context: string; state: string; updatedAt: string }>();
    for (const item of statuses) {
      const context = text(item.context);
      const state = text(item.status ?? item.state);
      if (!context || !state) throw new Error("Invalid Gitea commit status");
      if ((current.get(context)?.id ?? 0) < item.id) {
        current.set(context, { id: item.id, context, state, updatedAt: timestamp(item.updated_at ?? item.created_at) });
      }
    }
    const checks = [...current.values()].sort((a, b) => a.id - b.id);
    if (!checks.length || checks.some(({ state }) => !["success", "failure", "error", "warning"].includes(state))) {
      return result();
    }
    const outcome = digest("checks", headSha, checks.map(check => [check.id, check.state]));
    if (outcome !== previous?.marker) {
      const state = ["error", "failure", "warning", "success"].find(s => checks.some(check => check.state === s));
      const at = checks.reduce((a, b) => Date.parse(a.updatedAt) > Date.parse(b.updatedAt) ? a : b).updatedAt;
      emit(transitionId("settled", outcome), at, {
        eventType: "CommitStatusEvent", action: "settled", headSha, state, checks,
      }, `checks ${state}`);
    }
    return result();
  }

  const comments = await list(api, `${root}/issues/${number}/comments`, "comments");
  const reviews = await list(api, `${root}/pulls/${number}/reviews`, "reviews");
  const changes = [
    ...comments.map(item => ({
      id: digest("comment", item.id, item.updated_at ?? item.created_at), at: timestamp(item.updated_at ?? item.created_at),
      item, type: "IssueCommentEvent",
    })),
    ...reviews.map(item => ({
      id: digest("review", item.id, item.state, item.dismissed, item.submitted_at),
      at: timestamp(item.submitted_at ?? item.updated_at ?? item.created_at), item, type: "PullRequestReviewEvent",
    })),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.item.id - b.item.id);

  // A fresh subscription observes the PR, not the historical discussion.
  // On catch-up, checkpoint only the delivered prefix. Hold back the terminal
  // event until discussion is drained: Holon may retire immediately on it.
  const seen = new Set(previous?.seen);
  let hasMore = false;
  for (const { id, at, item, type } of changes) {
    if (previous && !seen.has(id)) {
      if (events.length === maxEvents) {
        hasMore = true;
        continue;
      }
      const review = type === "PullRequestReviewEvent";
      emit(id, at, {
        eventType: type, action: review ? "submitted" : "commented",
        ...(review ? { reviewId: item.id, state: text(item.state), dismissed: item.dismissed === true }
          : { commentId: item.id }),
        body: text(item.body), url: text(item.html_url), author: text(item.user && row(item.user).login),
      }, review ? "review" : "comment");
    }
    next.seen.push(id);
  }
  next.seen.sort();
  if (previous?.marker !== marker) {
    if (events.length === maxEvents) hasMore = true;
    else snapshot();
  }
  return result(hasMore);
}
