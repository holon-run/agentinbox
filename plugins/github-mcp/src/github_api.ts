/**
 * Minimal GitHub REST client for the MCP event plugin.
 *
 * Credential boundary: the plugin never reads `~/.uxc/` or any Holon-owned
 * store. The host injects the token through a controlled environment
 * variable (`GITHUB_TOKEN` or `GH_TOKEN`, per the MCP Event Plugin Contract
 * RFC) and may point `GITHUB_API_URL` at a GitHub Enterprise instance.
 *
 * All errors are sanitized: transport error messages never include request
 * headers, tokens, or full URLs with credentials.
 */

import { createHash } from "node:crypto";
import { githubWebInstance } from "./business_keys";
import { githubRequests, type JsonRead } from "./github_requests";

export interface GithubApiOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  token?: string | null;
  now?: () => Date;
}

export class GithubApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "GithubApiError";
  }
}

const DEFAULT_BASE_URL = "https://api.github.com";
const MAX_JSON_BYTES = 10 * 1024 * 1024;

type FetchLike = typeof fetch;

export class GithubApi {
  readonly businessInstance: string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly baseUrl: string;
  private readonly token: string | null;
  private readonly scope: string;
  private readonly requests: ReturnType<typeof githubRequests>;
  readonly now: () => Date;

  constructor(options: GithubApiOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const env = process.env;
    this.baseUrl = (options.baseUrl ?? env.GITHUB_API_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.businessInstance = githubWebInstance(this.baseUrl);
    this.token = options.token !== undefined ? options.token : (env.GITHUB_TOKEN ?? env.GH_TOKEN ?? null);
    // Exact bearer identity, not a username or credential alias. Never store
    // raw credentials in shared keys (the base URL can also be sensitive).
    this.scope = createHash("sha256").update(JSON.stringify([this.baseUrl, this.token || null])).digest("hex");
    this.requests = githubRequests(this.fetchImpl);
    this.now = options.now ?? (() => new Date());
  }

  /** Bearer token the host injected, or null for unauthenticated access. */
  authenticated(): boolean {
    return typeof this.token === "string" && this.token.length > 0;
  }

  async listRepoEvents(owner: string, repo: string, options: { perPage?: number; page?: number; fresh?: boolean } = {}): Promise<Array<Record<string, unknown>>> {
    const query = new URLSearchParams({ per_page: String(options.perPage ?? 100) });
    if (options.page && options.page > 1) {
      query.set("page", String(options.page));
    }
    return this.getJson(`/repos/${owner}/${repo}/events?${query}`, options.fresh, (body) => {
      if (!Array.isArray(body)) {
        throw new GithubApiError(502, "GitHub repository events response was not a list");
      }
    }) as Promise<Array<Record<string, unknown>>>;
  }

  async listPullActivity(
    owner: string, repo: string, number: number,
    resource: "issue-comments" | "reviews" | "review-comments",
    page: number, since: string,
  ): Promise<Array<Record<string, unknown>>> {
    const query = new URLSearchParams({ per_page: "100", page: String(page) });
    const path = resource === "issue-comments"
      ? `issues/${number}/comments`
      : `pulls/${number}/${resource === "reviews" ? "reviews" : "comments"}`;
    if (resource !== "reviews") query.set("since", since);
    if (resource === "review-comments") {
      query.set("sort", "created");
      query.set("direction", "asc");
    }
    return this.getJson(`/repos/${owner}/${repo}/${path}?${query}`, false, (body) => {
      if (!Array.isArray(body)) {
        throw new GithubApiError(502, "GitHub PR activity response was not a list");
      }
    }) as Promise<Array<Record<string, unknown>>>;
  }

  async listPulls(
    owner: string,
    repo: string,
    options: { state?: "all" | "open" | "closed"; sort?: "updated"; direction?: "desc"; perPage?: number; page?: number } = {},
  ): Promise<Array<Record<string, unknown>>> {
    const query = new URLSearchParams({
      state: options.state ?? "all",
      sort: options.sort ?? "updated",
      direction: options.direction ?? "desc",
      per_page: String(options.perPage ?? 50),
    });
    if (options.page && options.page > 1) {
      query.set("page", String(options.page));
    }
    return this.getJson(`/repos/${owner}/${repo}/pulls?${query}`, false, (body) => {
      if (!Array.isArray(body)) {
        throw new GithubApiError(502, "GitHub pull requests response was not a list");
      }
    }) as Promise<Array<Record<string, unknown>>>;
  }

  async getPull(owner: string, repo: string, number: number, options: { fresh?: boolean } = {}): Promise<Record<string, unknown>> {
    return this.getJson(`/repos/${owner}/${repo}/pulls/${number}`, options.fresh, (body) => {
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new GithubApiError(502, "GitHub pull request response was not an object");
      }
    }) as Promise<Record<string, unknown>>;
  }

  async listWorkflowRunsByHeadSha(owner: string, repo: string, headSha: string, options: { perPage?: number } = {}): Promise<Array<Record<string, unknown>>> {
    const query = new URLSearchParams({ head_sha: headSha, per_page: String(options.perPage ?? 100) });
    const body = (await this.getJson(`/repos/${owner}/${repo}/actions/runs?${query}`, false, assertWorkflowRunsBody)) as Record<string, unknown>;
    return body.workflow_runs as Array<Record<string, unknown>>;
  }

  async listRepoWorkflowRuns(owner: string, repo: string, options: { perPage?: number } = {}): Promise<Array<Record<string, unknown>>> {
    const query = new URLSearchParams({ per_page: String(options.perPage ?? 100) });
    const body = (await this.getJson(`/repos/${owner}/${repo}/actions/runs?${query}`, false, assertWorkflowRunsBody)) as Record<string, unknown>;
    return body.workflow_runs as Array<Record<string, unknown>>;
  }

  async listRepoWorkflowRunsPage(owner: string, repo: string, options: {
    page: number;
    createdSince: string;
    branch?: string;
    event?: string;
  }): Promise<{ runs: unknown[]; totalCount: number }> {
    const query = new URLSearchParams({ per_page: "100", page: String(options.page), created: `>=${options.createdSince}` });
    if (options.branch !== undefined) query.set("branch", options.branch);
    if (options.event !== undefined) query.set("event", options.event);
    const body = (await this.getJson(`/repos/${owner}/${repo}/actions/runs?${query}`, false, (raw) => {
      const record = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
      if (!Array.isArray(record?.workflow_runs) || typeof record.total_count !== "number"
        || !Number.isSafeInteger(record.total_count) || record.total_count < 0) {
        throw new GithubApiError(502, "GitHub returned an invalid workflow run page");
      }
    })) as Record<string, unknown>;
    return { runs: body.workflow_runs as unknown[], totalCount: body.total_count as number };
  }

  async createIssueComment(input: { owner: string; repo: string; number: number; body: string }): Promise<Record<string, unknown>> {
    return (await this.postJson(`/repos/${input.owner}/${input.repo}/issues/${input.number}/comments`, { body: input.body })) as Record<string, unknown>;
  }

  async replyToReviewComment(input: { owner: string; repo: string; number: number; commentId: number; body: string }): Promise<Record<string, unknown>> {
    return (await this.postJson(`/repos/${input.owner}/${input.repo}/pulls/${input.number}/comments/${input.commentId}/replies`, { body: input.body })) as Record<string, unknown>;
  }

  async updateIssueState(input: { owner: string; repo: string; number: number; state: "open" | "closed"; stateReason?: string }): Promise<Record<string, unknown>> {
    const payload: Record<string, unknown> = { state: input.state };
    if (input.stateReason) {
      payload.state_reason = input.stateReason;
    }
    return (await this.patchJson(`/repos/${input.owner}/${input.repo}/issues/${input.number}`, payload)) as Record<string, unknown>;
  }

  async mergePullRequest(input: { owner: string; repo: string; number: number; mergeMethod?: string; commitTitle?: string; commitMessage?: string }): Promise<Record<string, unknown>> {
    const payload: Record<string, unknown> = {};
    if (input.mergeMethod) {
      payload.merge_method = input.mergeMethod;
    }
    if (input.commitTitle) {
      payload.commit_title = input.commitTitle;
    }
    if (input.commitMessage) {
      payload.commit_message = input.commitMessage;
    }
    return (await this.putJson(`/repos/${input.owner}/${input.repo}/pulls/${input.number}/merge`, payload)) as Record<string, unknown>;
  }

  private async getJson(path: string, fresh = false, validate?: (body: unknown) => void): Promise<unknown> {
    if (fresh) {
      return this.requestJson("GET", path, undefined, validate);
    }
    const now = () => this.now().getTime();
    this.requests.checkBudget(this.scope, now());
    return this.requests.read(`${this.scope}:${path}`, now, async () => {
      const read = await this.fetchJson("GET", path);
      validate?.(read.body);
      return read;
    });
  }

  private async postJson(path: string, payload: Record<string, unknown>): Promise<unknown> {
    return this.requestJson("POST", path, payload);
  }

  private async patchJson(path: string, payload: Record<string, unknown>): Promise<unknown> {
    return this.requestJson("PATCH", path, payload);
  }

  private async putJson(path: string, payload: Record<string, unknown>): Promise<unknown> {
    return this.requestJson("PUT", path, payload);
  }

  private async requestJson(
    method: string,
    path: string,
    payload?: Record<string, unknown>,
    validate?: (body: unknown) => void,
  ): Promise<unknown> {
    this.requests.checkBudget(this.scope, this.now().getTime());
    const read = await this.fetchJson(method, path, payload);
    validate?.(read.body);
    return read.body;
  }

  private async fetchJson(method: string, path: string, payload?: Record<string, unknown>): Promise<JsonRead> {
    let response: Response;
    try {
      const headers: Record<string, string> = {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "agentinbox-github-mcp",
      };
      if (this.token) {
        headers.authorization = `Bearer ${this.token}`;
      }
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
    } catch {
      throw new GithubApiError(0, "GitHub transport request failed");
    }
    return this.parseJsonResponse(method, response);
  }

  private async parseJsonResponse(method: string, response: Response): Promise<JsonRead> {
    if (response.status === 204 && method !== "GET") {
      return { body: {}, bytes: 2 };
    }
    const { status, headers } = response;
    if (status === 429 || (status === 403 && (headers.has("retry-after") || headers.get("x-ratelimit-remaining") === "0"))) {
      // Start the cooldown from the headers, even if the body can't be read.
      void response.body?.cancel().catch(() => {});
      this.requests.rateLimited(this.scope, status, headers, this.now().getTime());
    }
    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new GithubApiError(status, "GitHub response body could not be read");
    }
    if (text.length > MAX_JSON_BYTES) {
      throw new GithubApiError(response.status, "GitHub response body exceeded the plugin size budget");
    }
    let body: unknown = null;
    let bytes: number | null = null;
    if (text.length > 0) {
      try {
        body = JSON.parse(text);
        bytes = text.length * 2;
      } catch {
        body = null;
      }
    }
    if (!response.ok) {
      const message = (body && typeof body === "object" && typeof (body as Record<string, unknown>).message === "string")
        ? (body as Record<string, unknown>).message as string
        : `GitHub request failed with status ${response.status}`;
      if (status === 403 && /\b(?:API rate limit exceeded|secondary rate limit|abuse detection)\b/i.test(message)) {
        this.requests.rateLimited(this.scope, status, headers, this.now().getTime());
      }
      const retryAfter = headers.get("retry-after");
      const retryAfterMs = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : undefined;
      throw new GithubApiError(status, this.token ? message.replaceAll(this.token, "[redacted]") : message, {
        status,
        ...(retryAfterMs !== undefined && Number.isSafeInteger(retryAfterMs) ? { retryAfterMs } : {}),
      });
    }
    return { body, bytes };
  }
}

function assertWorkflowRunsBody(raw: unknown): void {
  const record = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!Array.isArray(record?.workflow_runs)) {
    throw new GithubApiError(502, "GitHub workflow runs response was invalid");
  }
}
