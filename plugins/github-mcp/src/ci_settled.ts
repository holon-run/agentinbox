/**
 * `github.pr.checks_settled` inbound event plane.
 *
 * PR-scoped port of the AgentInbox `github_repo_ci` convergence (#292):
 * - expected workflow set: explicit `expectedWorkflowIds` when provided,
 *   otherwise derived from workflows observed per GitHub trigger event
 *   (learned from the repo run history, carried in the cursor);
 * - completion barrier: all expected runs terminal and reporting a
 *   conclusion; an unknown expected set may only claim completion when every
 *   observed run is terminal and successful (observed-set-only). A stable
 *   green subset missing only historical workflows uses that same scope;
 * - emission policy (intermediate-state noise reduction): pending or
 *   unchanged intermediate states emit nothing. The plugin emits only
 *   converged outcomes - first actionable failure, settled result, hard
 *   timeout, and PR terminal close - each exactly once per fingerprint;
 * - PR merged/closed carries `lifecycle.terminal` so the host auto-retires
 *   the task-scoped subscription instead of polling a dead PR forever.
 */

import { createHash } from "node:crypto";
import { pullBaseRepoId, pullBusinessKeys } from "./business_keys";
import { encodeCursor, invalidParams, PluginEvent } from "./contract";
import { GithubApi, GithubApiError } from "./github_api";
import { GithubRateLimitError } from "./github_requests";
import {
  argumentScopeDigest,
  asBoolean,
  asNumber,
  asNumberArray,
  asRecord,
  asString,
  shortSha,
  sortedUniqueNumbers,
  sortedUniqueStrings,
  truncateText,
} from "./shared";

export const PR_CHECKS_SETTLED_EVENT_NAME = "github.pr.checks_settled";

const DEFAULT_CHECKS_POLL_INTERVAL_SECS = 30;
const OBSERVED_SUCCESS_GRACE_MS = 30_000;
const DEFAULT_SETTLE_TIMEOUT_SECS = 3600;
const ACTIONABLE_CI_FAILURES = new Set(["failure", "timed_out", "action_required", "startup_failure"]);
const MAX_OBSERVED_WORKFLOWS_PER_EVENT = 20;
const MAX_OBSERVED_TRIGGER_EVENTS = 12;
const MAX_RUNS_IN_PAYLOAD = 30;

export interface ChecksSettledArguments {
  repo: string;
  number: number;
  expectedWorkflowIds?: number[];
  timeoutSecs?: number;
  pollIntervalSecs?: number;
  terminalWakeClass?: "immediate" | "record_only";
}

interface ChecksSettledCursorState {
  v: 1;
  kind: "pr.checks";
  /** Argument-scope digest; a cursor scoped to other arguments is rejected. */
  scope?: string;
  headSha?: string;
  startedAt?: string;
  firstFingerprint?: string;
  finalFingerprint?: string;
  incompleteFingerprint?: string;
  notifiedFailures?: string[];
  terminalFingerprint?: string;
  selected?: Record<string, SelectedRunIdentity>;
  observedWorkflowsByEvent?: Record<string, number[]>;
  observedSuccess?: { fingerprint: string; sinceMs: number };
}

/** Selected run identity per workflow evidence key, for generation tracking. */
interface SelectedRunIdentity {
  runId: number;
  attempt: number;
  createdAt: string;
  updatedAt: string;
}

interface RunEvidence {
  runId: number;
  workflowId: number | null;
  event: string | null;
  attempt: number;
  headSha: string;
  createdAt: string;
  updatedAt: string;
  status: string | null;
  conclusion: string | null;
  name: string | null;
  htmlUrl: string | null;
}

export interface ChecksSettledPollOutcome {
  events: PluginEvent[];
  cursor: string | null;
  hasMore: boolean;
  nextPollMs: number;
}

export function parseChecksSettledArguments(raw: Record<string, unknown>): ChecksSettledArguments {
  const repo = asString(raw.repo);
  if (!repo) {
    throw invalidParams("github.pr.checks_settled requires arguments.repo", { field: "repo" });
  }
  const [owner, name] = repo.split("/");
  if (!owner || !name) {
    throw invalidParams("arguments.repo must be in owner/name form", { field: "repo" });
  }
  const number = asNumber(raw.number);
  if (number === undefined || !Number.isInteger(number) || number <= 0) {
    throw invalidParams("github.pr.checks_settled requires a positive integer arguments.number", { field: "number" });
  }
  const expectedWorkflowIds = asNumberArray(raw.expectedWorkflowIds);
  if (raw.expectedWorkflowIds !== undefined && expectedWorkflowIds === undefined) {
    throw invalidParams("expectedWorkflowIds must be a non-empty array of unique positive integers", { field: "expectedWorkflowIds" });
  }
  if (expectedWorkflowIds && new Set(expectedWorkflowIds).size !== expectedWorkflowIds.length) {
    throw invalidParams("expectedWorkflowIds must not contain duplicates", { field: "expectedWorkflowIds" });
  }
  const timeoutSecs = asNumber(raw.timeoutSecs);
  const pollIntervalSecs = asNumber(raw.pollIntervalSecs);
  const terminalWakeClass = raw.terminalWakeClass;
  if (terminalWakeClass !== undefined && terminalWakeClass !== "immediate" && terminalWakeClass !== "record_only") {
    throw invalidParams("terminalWakeClass must be immediate or record_only", { field: "terminalWakeClass" });
  }
  return {
    repo,
    number,
    ...(expectedWorkflowIds ? { expectedWorkflowIds } : {}),
    ...(timeoutSecs && timeoutSecs > 0 ? { timeoutSecs } : {}),
    ...(pollIntervalSecs && pollIntervalSecs > 0 ? { pollIntervalSecs } : {}),
    terminalWakeClass,
  };
}

export async function pollChecksSettled(
  api: GithubApi,
  rawArgs: Record<string, unknown>,
  rawCursor: string | null | undefined,
  options: { maxEvents?: number; maxAgeMs?: number; log?: (message: string) => void },
): Promise<ChecksSettledPollOutcome> {
  const args = parseChecksSettledArguments(rawArgs);
  const [owner, repo] = args.repo.split("/");
  const argsScope = checksSettledCursorScope(args);
  const decoded = decodeCursorState(rawCursor, args, argsScope);
  const cursorState = decoded.state;
  if (decoded.diagnostic) {
    options.log?.(decoded.diagnostic);
  }
  const nextPollMs = Math.max(5, (args.pollIntervalSecs ?? DEFAULT_CHECKS_POLL_INTERVAL_SECS) * 1000);
  const timeoutMs = Math.max(0, (args.timeoutSecs ?? DEFAULT_SETTLE_TIMEOUT_SECS) * 1000);

  const pull = await api.getPull(owner, repo, args.number).catch((error: unknown) => {
    if (error instanceof GithubApiError && error.status === 404) {
      throw invalidParams(`pull request ${args.repo}#${args.number} does not exist`, { status: 404 });
    }
    throw error;
  });
  const prState = asString(pull.state) ?? "unknown";
  const prMerged = asBoolean(pull.merged) ?? false;
  const headSha = asString(asRecord(pull.head).sha) ?? undefined;

  const state: ChecksSettledCursorState = cursorState
    ? { ...cursorState, scope: argsScope }
    : { v: 1, kind: "pr.checks", scope: argsScope };

  const isBaselinePoll = !cursorState;
  const rawRuns = headSha
    ? await api.listWorkflowRunsByHeadSha(owner, repo, headSha, { perPage: 100 })
    : [];
  const runs = mergeRunEvidence(rawRuns);

  // A new convergence generation starts when the head sha changes or a
  // selected run advanced (a newer run of one workflow, or a higher attempt
  // on the same run - a same-sha retry). Phase markers reset so the new
  // attempt can notify again, and the settle timer restarts from the new
  // evidence instead of inheriting the previous attempt's timeout. Ported
  // from the daemon's generation tracking (`src/sources/github_ci.ts`).
  const sameHead = headSha && state.headSha === headSha;
  const advancedEvidence = advancedRunEvidence(state.selected, runs);
  if ((headSha && state.headSha !== headSha) || advancedEvidence.length > 0) {
    if (headSha) {
      state.headSha = headSha;
    }
    state.firstFingerprint = undefined;
    state.finalFingerprint = undefined;
    state.incompleteFingerprint = undefined;
    state.notifiedFailures = state.notifiedFailures?.filter((key) =>
      runs.some((run) => failureEvidenceKey(run) === key));
    state.startedAt = advancedEvidence.length > 0
      ? advancedEvidence
        .map((run) => (run.attempt > 1 ? run.updatedAt : run.createdAt))
        .filter(Boolean)
        .sort()[0]
      : undefined;
  }
  // A run seen on this head is not a history-only expectation, even if a
  // later listing temporarily omits it.
  const selected = selectedRunIdentity(runs);
  state.selected = sameHead && !args.expectedWorkflowIds ? { ...state.selected, ...selected } : selected;
  // An entire trigger can disappear from this poll, so the inferred set
  // alone cannot tell us whether the current listing covers this head.
  const missingObserved = Object.keys(state.selected).filter((key) => !selected[key]);

  if (runs.length === 0) {
    // No runs exist yet: omit startedAt instead of writing api.now(), so
    // staggered subscriptions created before CI starts stay byte-identical.
    state.startedAt = undefined;
  } else if (!state.startedAt) {
    state.startedAt = runs
      .map((run) => run.createdAt)
      .filter(Boolean)
      .sort()[0] ?? asString(pull.updated_at) ?? asString(pull.created_at);
  }

  // Learn the per-trigger-event workflow history used to derive the expected
  // set (#292). Skipped when the barrier is explicit.
  if (!args.expectedWorkflowIds) {
    const repoRuns = await api.listRepoWorkflowRuns(owner, repo, { perPage: 100 }).catch((error: unknown) => {
      if (error instanceof GithubRateLimitError) throw error;
      return [];
    });
    state.observedWorkflowsByEvent = learnObservedWorkflows(repoRuns, state.observedWorkflowsByEvent);
  }

  const now = api.now();
  const expected = settlementBarrier(args.expectedWorkflowIds, runs, state, now.getTime(), missingObserved);

  const fingerprint = `${prState}:${prMerged}:${asString(pull.closed_at) ?? ""}:${asString(pull.merged_at) ?? ""}`;

  const outcome = evaluateSettlement({
    runs,
    expected,
    missingObserved,
    state,
    nowMs: now.getTime(),
    timeoutMs,
  });

  // Assemble candidates first; notification markers persist only for the
  // events actually returned, so a truncated response re-derives the dropped
  // event on the next poll instead of suppressing it forever.
  const settlementCandidate = outcome
    ? settlementEvent(args.repo, args.number, headSha ?? "", runs, expected, outcome, now)
    : null;
  // First poll on a mid-flight generation: deliver one record-only snapshot
  // of the current CI state. The ledger learns the state without waking
  // anyone; the settled outcome still notifies when it arrives.
  const baselineCandidate = !outcome && isBaselinePoll && runs.length > 0
    ? baselineEvent(args.repo, args.number, headSha ?? "", runs, expected, now)
    : null;
  const terminalCandidate = prState === "closed" && state.terminalFingerprint !== fingerprint
    ? terminalEvent(args, pull, summarizeEvidence(runs, expected, outcome?.phase), now)
    : null;

  const candidates: PluginEvent[] = [];
  if (settlementCandidate) {
    candidates.push(settlementCandidate);
  }
  if (baselineCandidate) {
    candidates.push(baselineCandidate);
  }
  if (terminalCandidate) {
    candidates.push(terminalCandidate);
  }

  // Converged outcomes are few; truncation should never trigger in practice,
  // but honor the bound anyway.
  const maxEvents = options.maxEvents !== undefined ? Math.max(1, Math.floor(options.maxEvents)) : candidates.length;
  const events = candidates.slice(0, maxEvents);
  const hasMore = candidates.length > events.length;

  if (settlementCandidate && outcome && events.includes(settlementCandidate)) {
    applyOutcomeState(state, outcome, runs);
  }
  if (terminalCandidate && events.includes(terminalCandidate)) {
    state.terminalFingerprint = fingerprint;
  }

  // A convergence result describes the PR, not one workflow run/attempt.
  const keys = pull.number === args.number ? pullBusinessKeys(api.businessInstance, pullBaseRepoId(pull), pull.number) : {};
  return { events: events.map((event) => ({ ...event, ...keys })), cursor: encodeState(state), hasMore, nextPollMs };
}

/**
 * Same-trigger history can include path-filtered workflows from other PRs.
 * Give delayed runs a chance to appear before falling back to the existing
 * unknown-set contract. Measure from observation, not the age of the run.
 */
function settlementBarrier(
  explicit: number[] | undefined,
  runs: RunEvidence[],
  state: ChecksSettledCursorState,
  nowMs: number,
  missingObserved: string[],
): number[] | undefined {
  const expected = resolveExpectedWorkflowIds(explicit, runs, state.observedWorkflowsByEvent);
  const previous = state.observedSuccess;
  state.observedSuccess = undefined;
  if (explicit || !expected || missingObserved.length || !runs.length || !runs.every((run) => run.conclusion === "success")) {
    return expected;
  }
  const missing = expected.filter((id) => !runs.some((run) => run.workflowId === id));
  if (!missing.length) {
    return expected;
  }
  const fingerprint = evidenceFingerprint(runs);
  if (state.finalFingerprint === fingerprint) {
    // This exact green subset already settled earlier; omit the grace-window
    // wall-clock timestamp so settled cursors converge identically.
    return undefined;
  }
  state.observedSuccess = previous?.fingerprint === fingerprint ? previous : { fingerprint, sinceMs: nowMs };
  return nowMs - state.observedSuccess.sinceMs >= OBSERVED_SUCCESS_GRACE_MS ? undefined : expected;
}

interface SettlementOutcome {
  phase: "first_failure" | "settled" | "incomplete";
  reason: string;
  summary: string;
  fingerprint: string;
  complete: boolean;
}

/**
 * Pure convergence evaluation, ported from `decideGithubCiDigestFlush`.
 * Returns null when the current intermediate state must stay silent.
 */
export function evaluateSettlement(input: {
  runs: RunEvidence[];
  expected: number[] | undefined;
  missingObserved?: string[];
  state: Pick<ChecksSettledCursorState, "firstFingerprint" | "finalFingerprint" | "incompleteFingerprint" | "notifiedFailures" | "startedAt">;
  nowMs: number;
  timeoutMs: number;
}): SettlementOutcome | null {
  const { runs, expected, missingObserved = [], state, nowMs, timeoutMs } = input;
  if (runs.length === 0) {
    return null;
  }
  const startedMs = Date.parse(state.startedAt ?? "");
  const timedOut = Number.isFinite(startedMs) && Number.isFinite(nowMs) && nowMs - startedMs >= timeoutMs;
  const missing = expected?.filter((id) => !runs.some((run) => run.workflowId === id));
  const pending = runs.filter((run) => !isTerminalRun(run) || !run.conclusion).length;
  // An unknown expected set cannot certify completeness: only an
  // all-terminal, all-success observed set may claim observed-set-only
  // completion (#292).
  const complete = missingObserved.length === 0 && pending === 0 && (missing !== undefined
    ? missing.length === 0
    : runs.every((run) => run.conclusion === "success"));
  const failures = runs.filter((run) => ACTIONABLE_CI_FAILURES.has(run.conclusion ?? ""));
  const newFailure = failures.some((run) => !state.notifiedFailures?.includes(failureEvidenceKey(run)));
  const fingerprint = evidenceFingerprint(runs);

  if (newFailure && !state.firstFingerprint) {
    return {
      phase: "first_failure",
      reason: `first actionable failure on ${shortSha(runs[0].headSha)}`,
      summary: summarizeRuns(runs, "first failure", outcomeTarget(runs)),
      fingerprint,
      complete,
    };
  }
  if (complete && state.finalFingerprint !== fingerprint) {
    // A known expected set completes when every expected run is terminal;
    // that alone does not assert success. Claim success only when every run
    // actually succeeded; otherwise describe terminal completion and let the
    // failure counts speak.
    const allSucceeded = runs.every((run) => run.conclusion === "success");
    const terminalLabel = `final: all expected workflows terminal${failures.length > 0 ? `, ${failures.length} failed` : ""}`;
    return {
      phase: "settled",
      reason: expected === undefined
        ? `all observed runs terminal and successful on ${shortSha(runs[0].headSha)}`
        : allSucceeded
          ? `all expected runs succeeded on ${shortSha(runs[0].headSha)}`
          : `all expected runs terminal, not all successful on ${shortSha(runs[0].headSha)}`,
      summary: summarizeRuns(
        runs,
        expected === undefined
          ? "final: all observed workflows succeeded (observed set only)"
          : allSucceeded
            ? "final: all expected workflows succeeded"
            : terminalLabel,
        outcomeTarget(runs),
      ),
      fingerprint,
      complete,
    };
  }
  if (!complete && timedOut && !state.incompleteFingerprint) {
    return {
      phase: "incomplete",
      reason: `hard timeout on ${shortSha(runs[0].headSha)}`,
      summary: summarizeRuns(
        runs,
        missingObserved.length > 0
          ? `incomplete: previously observed runs missing: ${missingObserved.join(", ")}`
          : missing && missing.length > 0
            ? `incomplete: missing workflows: ${missing.join(", ")}`
            : pending > 0
              ? "timed out with pending runs"
              : "final (observed set only)",
        outcomeTarget(runs),
      ),
      fingerprint,
      complete,
    };
  }
  return null;
}

function applyOutcomeState(state: ChecksSettledCursorState, outcome: SettlementOutcome, runs: RunEvidence[]): void {
  if (outcome.phase === "first_failure") {
    state.firstFingerprint = outcome.fingerprint;
    if (outcome.complete) {
      state.finalFingerprint = outcome.fingerprint;
    }
  } else if (outcome.phase === "settled") {
    state.finalFingerprint = outcome.fingerprint;
  } else if (outcome.phase === "incomplete") {
    state.incompleteFingerprint = outcome.fingerprint;
  }
  if (state.observedSuccess && state.finalFingerprint === state.observedSuccess.fingerprint) {
    state.observedSuccess = undefined;
  }
  state.notifiedFailures = sortedUniqueStrings(
    runs
      .filter((run) => ACTIONABLE_CI_FAILURES.has(run.conclusion ?? ""))
      .map(failureEvidenceKey),
  );
}

function settlementEvent(
  repoRef: string,
  number: number,
  headSha: string,
  runs: RunEvidence[],
  expected: number[] | undefined,
  outcome: SettlementOutcome,
  now: Date,
): PluginEvent {
  const fingerprintHash = createHash("sha256").update(outcome.fingerprint).digest("hex").slice(0, 16);
  const failures = runs.filter((run) => ACTIONABLE_CI_FAILURES.has(run.conclusion ?? ""));
  const passed = runs.filter((run) => run.conclusion === "success").length;
  const pending = runs.filter((run) => !isTerminalRun(run) || !run.conclusion).length;
  return {
    eventId: `github:${repoRef}:pr:${number}:checks:${outcome.phase}:${fingerprintHash}`,
    name: PR_CHECKS_SETTLED_EVENT_NAME,
    timestamp: now.toISOString(),
    data: {
      repo: repoRef,
      number,
      headSha,
      phase: outcome.phase,
      reason: outcome.reason,
      summary: outcome.summary,
      complete: outcome.complete,
      expectedWorkflowIds: expected ?? null,
      expectedSetKnown: expected !== undefined,
      counts: { total: runs.length, passed, failed: failures.length, pending },
      failedWorkflows: failures.slice(0, MAX_RUNS_IN_PAYLOAD).map((run) => describeRun(run)),
      runs: runs.slice(0, MAX_RUNS_IN_PAYLOAD).map((run) => describeRun(run)),
    },
    _meta: {
      "io.holon.inbox": {
        subject: `repo:${repoRef}:pr:${number}`,
        groupKey: `repo:${repoRef}:pr:${number}:ci`,
        summary: truncateText(outcome.summary, 300) ?? undefined,
        wakeClass: "immediate",
      },
    },
  };
}

function baselineEvent(
  repoRef: string,
  number: number,
  headSha: string,
  runs: RunEvidence[],
  expected: number[] | undefined,
  now: Date,
): PluginEvent {
  const pending = runs.filter((run) => !isTerminalRun(run) || !run.conclusion).length;
  const passed = runs.filter((run) => run.conclusion === "success").length;
  const failed = runs.filter((run) => ACTIONABLE_CI_FAILURES.has(run.conclusion ?? "")).length;
  const summary = `CI baseline on ${shortSha(headSha)}: ${runs.length} run(s), ${passed} passed, ${failed} failed, ${pending} pending`;
  const fingerprintHash = createHash("sha256").update(evidenceFingerprint(runs)).digest("hex").slice(0, 16);
  return {
    eventId: `github:${repoRef}:pr:${number}:checks:baseline:${fingerprintHash}`,
    name: PR_CHECKS_SETTLED_EVENT_NAME,
    timestamp: now.toISOString(),
    data: {
      repo: repoRef,
      number,
      headSha,
      phase: "baseline",
      summary,
      complete: false,
      expectedWorkflowIds: expected ?? null,
      counts: { total: runs.length, passed, failed, pending },
      runs: runs.slice(0, MAX_RUNS_IN_PAYLOAD).map((run) => describeRun(run)),
    },
    _meta: {
      "io.holon.inbox": {
        subject: `repo:${repoRef}:pr:${number}`,
        groupKey: `repo:${repoRef}:pr:${number}:ci`,
        summary: truncateText(summary, 300) ?? undefined,
        wakeClass: "record_only",
      },
    },
  };
}

function terminalEvent(
  args: ChecksSettledArguments,
  pull: Record<string, unknown>,
  checksSummary: string | null,
  now: Date,
): PluginEvent {
  const { repo: repoRef, number, terminalWakeClass = "immediate" } = args;
  const merged = asBoolean(pull.merged) ?? false;
  // #376 review: keep the terminal eventId stable across cursor retries even
  // when GitHub omits closed_at/merged_at; fall back to updated_at, not now.
  const closedAt = asString(pull.closed_at) ?? asString(pull.merged_at) ?? asString(pull.updated_at) ?? "";
  const summary = `PR #${number} ${merged ? "merged" : "closed"}${checksSummary ? `: ${truncateText(checksSummary, 240)}` : ""}`;
  return {
    eventId: `github:${repoRef}:pr:${number}:checks:terminal:${merged ? "merged" : "closed"}:${closedAt}`,
    name: PR_CHECKS_SETTLED_EVENT_NAME,
    timestamp: closedAt || now.toISOString(),
    data: {
      repo: repoRef,
      number,
      phase: "terminal",
      state: "closed",
      merged,
      ...(asString(pull.merged_at) ? { mergedAt: asString(pull.merged_at) } : {}),
      url: asString(pull.html_url) ?? null,
      checksSummary,
    },
    _meta: {
      "io.holon.inbox": {
        subject: `repo:${repoRef}:pr:${number}`,
        groupKey: `repo:${repoRef}:pr:${number}:ci`,
        summary,
        wakeClass: terminalWakeClass,
        lifecycle: { terminal: true, state: "closed", result: merged ? "merged" : "closed" },
      },
    },
  };
}

function summarizeEvidence(runs: RunEvidence[], expected: number[] | undefined, phase?: string): string {
  return runs.length > 0
    ? summarizeRuns(runs, phase)
    : `no workflow runs observed${expected ? " (expected set configured)" : ""}`;
}

function outcomeTarget(runs: RunEvidence[]): string | undefined {
  return runs.length > 0 ? shortSha(runs[0].headSha) : undefined;
}

function describeRun(run: RunEvidence): Record<string, unknown> {
  return {
    workflowId: run.workflowId,
    runId: run.runId,
    name: run.name,
    status: run.status,
    conclusion: run.conclusion,
    attempt: run.attempt,
    event: run.event,
    htmlUrl: run.htmlUrl,
  };
}

/** Port of `summarizeCiEvidence`. */
function summarizeRuns(runs: RunEvidence[], phase?: string, target?: string): string {
  const failed: string[] = [];
  const other: string[] = [];
  let passed = 0;
  let running = 0;
  for (const run of runs) {
    if (run.conclusion === "success") {
      passed += 1;
    } else if (ACTIONABLE_CI_FAILURES.has(run.conclusion ?? "")) {
      failed.push(run.name ? `${run.name} (${run.conclusion})` : (run.conclusion as string));
    } else if (!isTerminalRun(run)) {
      running += 1;
    } else {
      other.push(run.name ? `${run.name} (${run.conclusion ?? "unknown conclusion"})` : (run.conclusion ?? "unknown conclusion"));
    }
  }
  const parts = [`${runs.length} workflow runs on ${shortSha(runs[0]?.headSha)}`];
  if (phase) {
    parts.push(phase);
  }
  if (failed.length > 0) {
    const shown = failed.slice(0, 3).join(", ");
    parts.push(`${failed.length} failed: ${shown}${failed.length > 3 ? ", …" : ""}`);
  }
  if (passed > 0) {
    parts.push(`${passed} passed`);
  }
  if (running > 0) {
    parts.push(`${running} still running`);
  }
  if (other.length > 0) {
    parts.push(`${other.length} non-success: ${other.slice(0, 3).join(", ")}${other.length > 3 ? ", …" : ""}`);
  }
  return `CI for ${target ?? shortSha(runs[0]?.headSha)}: ${parts.join(", ")}`;
}

function isTerminalRun(run: RunEvidence): boolean {
  return run.status === "completed" || Boolean(run.conclusion);
}

/** Selected run identity per evidence key, carried in the cursor. */
function selectedRunIdentity(runs: RunEvidence[]): Record<string, SelectedRunIdentity> {
  const selected: Record<string, SelectedRunIdentity> = {};
  for (const run of runs) {
    const key = run.workflowId == null ? `run:${run.runId}` : `workflow:${run.workflowId}`;
    selected[key] = { runId: run.runId, attempt: run.attempt, createdAt: run.createdAt, updatedAt: run.updatedAt };
  }
  return selected;
}

/**
 * Runs whose selected identity advanced since the previous poll: a newer
 * run of one workflow, or a higher attempt of the same run. An empty
 * previous map (first poll) counts every run as new evidence.
 */
function advancedRunEvidence(
  previous: Record<string, SelectedRunIdentity> | undefined,
  runs: RunEvidence[],
): RunEvidence[] {
  if (!previous) {
    return [...runs];
  }
  const advanced: RunEvidence[] = [];
  for (const run of runs) {
    const key = run.workflowId == null ? `run:${run.runId}` : `workflow:${run.workflowId}`;
    const prior = previous[key];
    if (!prior || prior.runId !== run.runId || run.attempt > prior.attempt) {
      advanced.push(run);
    }
  }
  return advanced;
}

function failureEvidenceKey(run: RunEvidence): string {
  return `${run.runId}:${run.attempt}`;
}

function evidenceFingerprint(runs: RunEvidence[]): string {
  return JSON.stringify([
    runs[0]?.headSha ?? "",
    runs.map((run) => [run.workflowId, run.runId, run.attempt, run.status, run.conclusion]),
  ]);
}

/**
 * Select the newest attempt per workflow for the head sha, ported from the
 * daemon's evidence key semantics: retries of one workflow collapse into a
 * single entry (newest run, then highest attempt); runs without a workflow id
 * stay per-run.
 */
function mergeRunEvidence(rawRuns: Array<Record<string, unknown>>): RunEvidence[] {
  const byEvidenceKey = new Map<string, RunEvidence>();
  for (const raw of rawRuns) {
    const run = asRecord(raw);
    const runId = asNumber(run.id);
    const runHeadSha = asString(run.head_sha);
    if (!runId || !runHeadSha) {
      continue;
    }
    const evidence: RunEvidence = {
      runId,
      workflowId: asNumber(run.workflow_id) ?? null,
      event: asString(run.event) ?? null,
      attempt: asNumber(run.run_attempt) ?? 1,
      headSha: runHeadSha,
      createdAt: asString(run.created_at) ?? "",
      updatedAt: asString(run.updated_at) ?? "",
      status: asString(run.status) ?? null,
      conclusion: asString(run.conclusion) ?? null,
      name: asString(run.name) ?? asString(run.display_title) ?? null,
      htmlUrl: asString(run.html_url) ?? null,
    };
    const key = evidence.workflowId == null ? `run:${evidence.runId}` : `workflow:${evidence.workflowId}`;
    const previous = byEvidenceKey.get(key);
    if (previous) {
      if (evidence.runId === previous.runId) {
        // Retries of one run: keep the highest attempt and the freshest
        // update of it.
        if (evidence.attempt < previous.attempt) {
          continue;
        }
        if (evidence.attempt === previous.attempt && isTerminalRun(previous)
          && (previous.conclusion || !evidence.conclusion)) {
          continue;
        }
        if (evidence.attempt === previous.attempt && !isTerminalRun(evidence)
          && timestamp(evidence.updatedAt) < timestamp(previous.updatedAt)) {
          continue;
        }
      } else {
        // Different runs of one workflow: recency decides. Attempt numbers
        // never compare across run ids - an older run with more attempts
        // must not mask a newer run's result.
        const newerRun = timestamp(evidence.createdAt) > timestamp(previous.createdAt)
          || (timestamp(evidence.createdAt) === timestamp(previous.createdAt) && evidence.runId > previous.runId);
        if (!newerRun) {
          continue;
        }
      }
      byEvidenceKey.set(key, evidence);
      continue;
    }
    byEvidenceKey.set(key, evidence);
  }
  return Array.from(byEvidenceKey.values()).sort((left, right) => (left.workflowId ?? 0) - (right.workflowId ?? 0));
}

function timestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Port of `resolveExpectedWorkflowIds`: an explicit set stays authoritative;
 * otherwise derive the union of workflows observed for each trigger event
 * seen in the current runs. Any trigger event without history leaves the set
 * unknown (undefined) rather than empty.
 */
function resolveExpectedWorkflowIds(
  expectedWorkflowIds: number[] | undefined,
  runs: RunEvidence[],
  observedWorkflowsByEvent: Record<string, number[]> | undefined,
): number[] | undefined {
  if (expectedWorkflowIds) {
    return expectedWorkflowIds;
  }
  if (!observedWorkflowsByEvent) {
    return undefined;
  }
  const eventTypes = new Set<string>();
  for (const run of runs) {
    if (run.event) {
      eventTypes.add(run.event);
    }
  }
  if (eventTypes.size === 0) {
    return undefined;
  }
  const derived = new Set<number>();
  for (const eventType of eventTypes) {
    const workflows = observedWorkflowsByEvent[eventType];
    if (!Array.isArray(workflows) || workflows.length === 0) {
      return undefined;
    }
    for (const workflowId of workflows) {
      derived.add(workflowId);
    }
  }
  return derived.size > 0 ? Array.from(derived).sort((a, b) => a - b) : undefined;
}

/** Merge repo run history into the learned per-event workflow map, bounded. */
function learnObservedWorkflows(
  repoRuns: Array<Record<string, unknown>>,
  previous: Record<string, number[]> | undefined,
): Record<string, number[]> {
  const learned: Record<string, number[]> = {};
  for (const [event, workflows] of Object.entries(previous ?? {})) {
    learned[event] = [...workflows].slice(-MAX_OBSERVED_WORKFLOWS_PER_EVENT);
  }
  for (const raw of repoRuns) {
    const run = asRecord(raw);
    const event = asString(run.event);
    const workflowId = asNumber(run.workflow_id);
    if (!event || !workflowId) {
      continue;
    }
    const workflows = learned[event] ?? [];
    if (!workflows.includes(workflowId)) {
      workflows.push(workflowId);
    }
    learned[event] = workflows.slice(-MAX_OBSERVED_WORKFLOWS_PER_EVENT);
  }
  const events = Object.keys(learned).sort();
  const bounded: Record<string, number[]> = {};
  for (const event of events.slice(-MAX_OBSERVED_TRIGGER_EVENTS)) {
    bounded[event] = sortedUniqueNumbers(learned[event]).slice(-MAX_OBSERVED_WORKFLOWS_PER_EVENT);
  }
  return bounded;
}

export function checksSettledCursorScope(args: ChecksSettledArguments): string {
  return argumentScopeDigest(checksSettledScopeArguments(args));
}

function checksSettledScopeArguments(args: ChecksSettledArguments): Record<string, unknown> {
  return {
    repo: args.repo,
    number: args.number,
    ...(args.expectedWorkflowIds ? { expectedWorkflowIds: [...args.expectedWorkflowIds] } : {}),
    ...(args.timeoutSecs ? { timeoutSecs: args.timeoutSecs } : {}),
    ...(args.terminalWakeClass ? { terminalWakeClass: args.terminalWakeClass } : {}),
  };
}

function isPlainStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

interface DecodedChecksSettledCursor {
  state: ChecksSettledCursorState | null;
  diagnostic?: string;
}

function decodeCursorState(
  rawCursor: string | null | undefined,
  args: ChecksSettledArguments,
  scope: string,
): DecodedChecksSettledCursor {
  if (rawCursor === null || rawCursor === undefined || rawCursor === "") {
    return { state: null };
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(rawCursor, "base64url").toString("utf8"));
  } catch {
    throw invalidParams("pr.checks cursor is malformed", { field: "cursor", reason: "malformed" });
  }
  const record = asRecord(value);
  if (record.kind !== "pr.checks" || record.v !== 1) {
    throw invalidParams("cursor does not belong to github.pr.checks_settled", { field: "cursor", reason: "wrong_kind" });
  }
  const recordScope = asString(record.scope);
  if (recordScope === undefined) {
    // Legacy cursor (pre-scope): it records neither repo nor number, so its
    // settlement markers cannot be attributed safely. Fall back to a fresh
    // baseline poll instead of a blind cast.
    return {
      state: null,
      diagnostic: `github.pr.checks_settled legacy cursor reset reason=legacy_missing_scope repo=${args.repo} number=${args.number}`,
    };
  }
  if (recordScope !== scope) {
    throw invalidParams("cursor does not belong to these arguments", { field: "cursor", reason: "wrong_scope" });
  }
  const bad = () => invalidParams("pr.checks cursor is malformed", { field: "cursor", reason: "invalid_state" });
  for (const key of ["headSha", "startedAt", "firstFingerprint", "finalFingerprint",
    "incompleteFingerprint", "terminalFingerprint"] as const) {
    if (record[key] !== undefined && asString(record[key]) === undefined) throw bad();
  }
  if (record.notifiedFailures !== undefined && !isPlainStringArray(record.notifiedFailures)) throw bad();
  if (record.selected !== undefined) {
    const selected = asRecord(record.selected);
    for (const raw of Object.values(selected)) {
      const entry = asRecord(raw);
      const runId = asNumber(entry.runId);
      const attempt = asNumber(entry.attempt);
      if (!runId || !Number.isInteger(runId) || !attempt || !Number.isInteger(attempt)
        || asString(entry.createdAt) === undefined || asString(entry.updatedAt) === undefined) {
        throw bad();
      }
    }
  }
  if (record.observedWorkflowsByEvent !== undefined) {
    const observed = asRecord(record.observedWorkflowsByEvent);
    if (!Object.values(observed).every((raw) => Array.isArray(raw) && raw.every((item) => typeof item === "number"))) {
      throw bad();
    }
  }
  if (record.observedSuccess !== undefined) {
    const success = asRecord(record.observedSuccess);
    if (asString(success.fingerprint) === undefined
      || asNumber(success.sinceMs) === undefined || !Number.isFinite(asNumber(success.sinceMs))) {
      throw bad();
    }
  }
  return { state: record as unknown as ChecksSettledCursorState };
}

function encodeState(state: ChecksSettledCursorState): string {
  return encodeCursor(state);
}
