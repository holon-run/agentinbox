/** Repository Actions snapshots. This plane never queries or follows a PR. */
import { createHash } from "node:crypto";
import { encodeCursor, EventDescriptor, JsonRpcError, PluginEvent, PluginRpcError, replayableConsumptionMeta } from "./contract";
import { GithubApi, GithubApiError } from "./github_api";
import { asRecord, asString } from "./shared";

const NAME = "github.repo.ci_runs";
const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_LOOKBACK_HOURS = 24;
const MAX_LOOKBACK_HOURS = 168;
const MAX_POLL_INTERVAL_SECS = 86_400;
// GitHub caps filtered Actions run searches at 1,000 results.
const MAX_RESULTS = 1000;
const PAGE_SIZE = 100;
const TRIGGERS = [
  "branch_protection_rule", "check_run", "check_suite", "create", "delete",
  "deployment", "deployment_status", "discussion", "discussion_comment", "fork", "gollum",
  "image_version", "issue_comment", "issues", "label", "merge_group", "milestone", "page_build",
  "public", "pull_request", "pull_request_review", "pull_request_review_comment", "pull_request_target",
  "push", "registry_package", "release", "repository_dispatch", "schedule", "status", "watch",
  "workflow_call", "workflow_dispatch", "workflow_run",
];
const CONCLUSIONS = [
  "action_required", "cancelled", "failure", "neutral", "skipped", "stale", "startup_failure",
  "success", "timed_out",
];
const text = { type: "string", minLength: 1 };
const id = { type: "integer", minimum: 1 };
const nullableText = { type: ["string", "null"] };
const arrayOf = (items: Record<string, unknown>) => ({ type: "array", minItems: 1, items });
const payloadProperties = {
  repo: { type: "string" },
  runId: id,
  attempt: id,
  workflowId: { type: ["integer", "null"] },
  workflowName: nullableText,
  headSha: nullableText,
  branch: nullableText,
  event: nullableText,
  status: { type: "string" },
  conclusion: nullableText,
  url: nullableText,
  pullRequests: {
    type: "array",
    items: { type: "object", required: ["number", "url"], properties: { number: id, url: nullableText } },
  },
};

export const CI_RUNS_DESCRIPTOR: EventDescriptor = {
  name: NAME,
  description: "Observed GitHub Actions run states and attempts for one repository, including runs with no pull request.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["repo"],
    properties: {
      repo: { ...text, description: "Repository in owner/name form." },
      branches: { ...arrayOf(text), description: "Exact head branches, case-sensitive." },
      events: { ...arrayOf({ type: "string", enum: TRIGGERS }), description: "GitHub Actions trigger events." },
      workflows: {
        ...arrayOf({ anyOf: [text, id] }),
        description: "Exact workflow names (case-sensitive) or numeric workflow IDs.",
      },
      conclusions: {
        ...arrayOf({ type: "string", enum: CONCLUSIONS }),
        description: "Only completed runs with one of these conclusions.",
      },
      lookbackHours: { ...id, maximum: MAX_LOOKBACK_HOURS, default: DEFAULT_LOOKBACK_HOURS },
      pollIntervalSecs: { type: "integer", minimum: 5, maximum: MAX_POLL_INTERVAL_SECS, default: 30 },
    },
  },
  payloadSchema: { type: "object", required: Object.keys(payloadProperties), properties: payloadProperties },
  delivery: ["poll"],
  _meta: replayableConsumptionMeta(),
};

function invalid(field: string, reason: string): never {
  throw new PluginRpcError(JsonRpcError.InvalidParams, `${NAME}: ${field} ${reason}`, { field });
}

function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
}

function filter<T extends string | number>(
  raw: unknown, field: string, valid: (value: unknown) => value is T,
): T[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every(valid)) {
    invalid(field, "must be a non-empty array of allowed values");
  }
  // Canonicalize filters: order and duplicates don't change cursor scope.
  return [...new Set(raw as T[])].sort((a, b) => typeof a === typeof b
    ? (a < b ? -1 : a > b ? 1 : 0) : (typeof a === "number" ? -1 : 1));
}

function oneOf(values: string[]): (value: unknown) => value is string {
  return (value): value is string => typeof value === "string" && values.includes(value);
}

function integer(raw: unknown, field: string, fallback: number, min: number, max: number): number {
  if (raw === undefined) return fallback;
  if (!isId(raw) || raw < min || raw > max) invalid(field, `must be an integer between ${min} and ${max}`);
  return raw;
}

function parseArgs(raw: Record<string, unknown>) {
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(CI_RUNS_DESCRIPTOR.inputSchema.properties as object, key)) invalid(key, "is not supported");
  }
  if (typeof raw.repo !== "string" || !/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(raw.repo)
    || /\/\.\.?$/.test(raw.repo)) {
    invalid("repo", "must be in owner/name form");
  }
  return {
    repo: raw.repo.toLowerCase(),
    branches: filter(raw.branches, "branches", isText),
    events: filter(raw.events, "events", oneOf(TRIGGERS)),
    workflows: filter(raw.workflows, "workflows", (value): value is string | number => isText(value) || isId(value)),
    conclusions: filter(raw.conclusions, "conclusions", oneOf(CONCLUSIONS)),
    lookbackHours: integer(raw.lookbackHours, "lookbackHours", DEFAULT_LOOKBACK_HOURS, 1, MAX_LOOKBACK_HOURS),
    pollIntervalSecs: integer(raw.pollIntervalSecs, "pollIntervalSecs", 30, 5, MAX_POLL_INTERVAL_SECS),
  };
}

interface RunSnapshot {
  runId: number;
  attempt: number;
  workflowId: number | null;
  workflowName: string | null;
  headSha: string | null;
  branch: string | null;
  event: string | null;
  status: string;
  conclusion: string | null;
  url: string | null;
  pullRequests: Array<{ number: number; url: string | null }>;
  createdMs: number;
  updatedMs: number;
}

interface CursorState {
  v: 1;
  kind: typeof NAME;
  scope: string;
  // A run can appear on multiple pages or temporarily disappear from the list.
  // Keep each observed state until the run actually ages out of the scan.
  seen: Array<[key: string, createdMs: number]>;
  pending: RunSnapshot[];
}

function token(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9_]*$/.test(value);
}

function normalizeRun(value: unknown): RunSnapshot | null {
  const raw = asRecord(value);
  const createdMs = Date.parse(asString(raw.created_at) ?? "");
  const updatedMs = Date.parse(asString(raw.updated_at) ?? "");
  if (!isId(raw.id) || !token(raw.status) || !Number.isFinite(createdMs)) return null;
  const pullRequests: RunSnapshot["pullRequests"] = [];
  for (const value of Array.isArray(raw.pull_requests) ? raw.pull_requests : []) {
    const pr = asRecord(value);
    if (isId(pr.number)) pullRequests.push({ number: pr.number, url: asString(pr.html_url) ?? asString(pr.url) ?? null });
  }
  pullRequests.sort((left, right) =>
    left.number - right.number || ((left.url ?? "") < (right.url ?? "") ? -1 : (left.url ?? "") > (right.url ?? "") ? 1 : 0));
  return {
    runId: raw.id,
    attempt: isId(raw.run_attempt) ? raw.run_attempt : 1,
    workflowId: isId(raw.workflow_id) ? raw.workflow_id : null,
    workflowName: asString(raw.name) ?? null,
    headSha: asString(raw.head_sha) ?? null,
    branch: asString(raw.head_branch) ?? null,
    event: asString(raw.event) ?? null,
    status: raw.status,
    conclusion: token(raw.conclusion) ? raw.conclusion : null,
    url: asString(raw.html_url) ?? null,
    pullRequests,
    createdMs,
    updatedMs: Number.isFinite(updatedMs) ? Math.max(createdMs, updatedMs) : createdMs,
  };
}

function cursorState(raw: string | null | undefined, scope: string): CursorState {
  if (raw == null) return { v: 1, kind: NAME, scope, seen: [], pending: [] };
  let state: CursorState;
  try {
    state = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    invalid("cursor", "is malformed");
  }
  if (state?.v !== 1 || state.kind !== NAME || state.scope !== scope || !Array.isArray(state.seen)
    || !Array.isArray(state.pending) || !state.seen.every((entry) => Array.isArray(entry)
      && typeof entry[0] === "string" && Number.isFinite(entry[1]))
    || !state.pending.every((run) => run && isId(run.runId) && isId(run.attempt) && token(run.status)
      && Number.isFinite(run.updatedMs) && Math.abs(run.updatedMs) <= 8.64e15 && Array.isArray(run.pullRequests))) {
    invalid("cursor", "is malformed or belongs to a different repository or filter");
  }
  return state;
}

function stateKey(run: RunSnapshot): string {
  return `workflow_run:${run.runId}:${run.attempt}:${run.status}:${run.conclusion ?? "-"}`;
}

function matches<T>(options: T[], ...values: Array<T | null>): boolean {
  return options.length === 0 || values.some((value) => value !== null && options.includes(value));
}

function toEvent(repo: string, run: RunSnapshot): PluginEvent {
  const { createdMs: _createdMs, updatedMs, ...data } = run;
  const outcome = run.conclusion ?? run.status;
  return {
    eventId: `${repo}:${stateKey(run)}`,
    name: NAME,
    timestamp: new Date(updatedMs).toISOString(),
    data: { repo, ...data },
    _meta: {
      "io.holon.inbox": {
        subject: `${run.workflowName ?? "Workflow"}: ${outcome}`,
        groupKey: `${repo}:workflow_run:${run.runId}`,
        summary: `${repo} · run ${run.runId} · attempt ${run.attempt} · ${outcome}`,
        // A completed run does not terminate a repository subscription.
        wakeClass: "windowed",
      },
    },
  };
}

export async function pollCiRuns(
  api: GithubApi,
  rawArgs: Record<string, unknown>,
  rawCursor: string | null | undefined,
  options: { maxEvents?: number; maxAgeMs?: number; log?: (message: string) => void },
) {
  const { pollIntervalSecs, ...args } = parseArgs(rawArgs);
  const scope = createHash("sha256").update(JSON.stringify(args)).digest("hex");
  const state = cursorState(rawCursor, scope);
  const nowMs = api.now().getTime();
  const sinceMs = Math.floor((nowMs - args.lookbackHours * HOUR_MS) / 1000) * 1000;
  const seen = new Map(state.seen.filter(([, createdMs]) => createdMs >= sinceMs));

  if (state.pending.length === 0) {
    const [owner, repo] = args.repo.split("/");
    const createdSince = new Date(sinceMs).toISOString().replace(".000Z", "Z");
    const observed = new Map<string, RunSnapshot>();
    for (let page = 1; page <= MAX_RESULTS / PAGE_SIZE; page++) {
      const { runs, totalCount } = await api.listRepoWorkflowRunsPage(owner, repo, {
        page,
        createdSince,
        ...(args.branches.length === 1 ? { branch: args.branches[0] } : {}),
        ...(args.events.length === 1 ? { event: args.events[0] } : {}),
      });
      if (totalCount >= MAX_RESULTS || (page === MAX_RESULTS / PAGE_SIZE && runs.length >= PAGE_SIZE)) {
        throw new GithubApiError(422, `${NAME} hit GitHub's 1000-run search limit; shorten lookbackHours or select one branch or trigger`);
      }
      for (const item of runs) {
        const run = normalizeRun(item);
        if (!run || run.createdMs < sinceMs
          || !matches(args.branches, run.branch) || !matches(args.events, run.event)
          || !matches(args.workflows, run.workflowName, run.workflowId)
          || (args.conclusions.length > 0 && (run.status !== "completed" || !matches(args.conclusions, run.conclusion)))) {
          continue;
        }
        const key = stateKey(run);
        if (seen.has(key)) continue;
        const previous = observed.get(key);
        if (!previous || run.updatedMs > previous.updatedMs
          || (run.updatedMs === previous.updatedMs && run.pullRequests.length > previous.pullRequests.length)) {
          observed.set(key, run);
        }
      }
      if (runs.length < PAGE_SIZE || page * PAGE_SIZE >= totalCount) break;
    }
    for (const [key, run] of observed) seen.set(key, run.createdMs);
    if (rawCursor != null) {
      state.pending = [...observed.values()].sort((a, b) => a.updatedMs - b.updatedMs
        || a.runId - b.runId || a.attempt - b.attempt || Number(a.status === "completed") - Number(b.status === "completed"));
    }
  }

  const minUpdatedMs = options.maxAgeMs === undefined ? -Infinity : nowMs - options.maxAgeMs;
  const pending = state.pending.filter((run) => run.updatedMs >= minUpdatedMs);
  const limit = Math.min(options.maxEvents || 50, 200);
  const events = pending.slice(0, limit).map((run) => toEvent(args.repo, run));
  state.pending = pending.slice(limit);
  state.seen = [...seen].sort((left, right) =>
    (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : left[1] - right[1]));
  return {
    events,
    cursor: encodeCursor(state),
    hasMore: state.pending.length > 0,
    nextPollMs: pollIntervalSecs * 1000,
  };
}
