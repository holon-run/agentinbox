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

import { githubWebInstance } from "./business_keys";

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
  readonly now: () => Date;

  constructor(options: GithubApiOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const env = process.env;
    this.baseUrl = (options.baseUrl ?? env.GITHUB_API_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.businessInstance = githubWebInstance(this.baseUrl);
    this.token = options.token !== undefined ? options.token : (env.GITHUB_TOKEN ?? env.GH_TOKEN ?? null);
    this.now = options.now ?? (() => new Date());
  }

  /** Bearer token the host injected, or null for unauthenticated access. */
  authenticated(): boolean {
    return typeof this.token === "string" && this.token.length > 0;
  }

  async listRepoEvents(owner: string, repo: string, options: { perPage?: number; page?: number } = {}): Promise<Array<Record<string, unknown>>> {
    const query = new URLSearchParams({ per_page: String(options.perPage ?? 100) });
    if (options.page && options.page > 1) {
      query.set("page", String(options.page));
    }
    return this.getJson(`/repos/${owner}/${repo}/events?${query}`) as Promise<Array<Record<string, unknown>>>;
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
    const result = await this.getJson(`/repos/${owner}/${repo}/${path}?${query}`);
    if (!Array.isArray(result)) throw new GithubApiError(502, "GitHub PR activity response was not a list");
    return result;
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
    return this.getJson(`/repos/${owner}/${repo}/pulls?${query}`) as Promise<Array<Record<string, unknown>>>;
  }

  async getPull(owner: string, repo: string, number: number): Promise<Record<string, unknown>> {
    return this.getJson(`/repos/${owner}/${repo}/pulls/${number}`) as Promise<Record<string, unknown>>;
  }

  async listWorkflowRunsByHeadSha(owner: string, repo: string, headSha: string, options: { perPage?: number } = {}): Promise<Array<Record<string, unknown>>> {
    const query = new URLSearchParams({ head_sha: headSha, per_page: String(options.perPage ?? 100) });
    const body = (await this.getJson(`/repos/${owner}/${repo}/actions/runs?${query}`)) as Record<string, unknown>;
    return Array.isArray(body.workflow_runs) ? (body.workflow_runs as Array<Record<string, unknown>>) : [];
  }

  async listRepoWorkflowRuns(owner: string, repo: string, options: { perPage?: number } = {}): Promise<Array<Record<string, unknown>>> {
    const query = new URLSearchParams({ per_page: String(options.perPage ?? 100) });
    const body = (await this.getJson(`/repos/${owner}/${repo}/actions/runs?${query}`)) as Record<string, unknown>;
    return Array.isArray(body.workflow_runs) ? (body.workflow_runs as Array<Record<string, unknown>>) : [];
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
    const body = (await this.getJson(`/repos/${owner}/${repo}/actions/runs?${query}`)) as Record<string, unknown> | null;
    if (!Array.isArray(body?.workflow_runs) || typeof body.total_count !== "number"
      || !Number.isSafeInteger(body.total_count) || body.total_count < 0) {
      throw new GithubApiError(502, "GitHub returned an invalid workflow run page");
    }
    return { runs: body.workflow_runs, totalCount: body.total_count };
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

  private async getJson(path: string): Promise<unknown> {
    return this.requestJson("GET", path);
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

  private async requestJson(method: string, path: string, payload?: Record<string, unknown>): Promise<unknown> {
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
    } catch (error) {
      throw new GithubApiError(0, `GitHub request failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return this.parseJsonResponse(response);
  }

  private async parseJsonResponse(response: Response): Promise<unknown> {
    if (response.status === 204) {
      return {};
    }
    const text = await response.text();
    if (text.length > MAX_JSON_BYTES) {
      throw new GithubApiError(response.status, "GitHub response body exceeded the plugin size budget");
    }
    let body: unknown = null;
    if (text.length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    if (!response.ok) {
      const message = (body && typeof body === "object" && typeof (body as Record<string, unknown>).message === "string")
        ? (body as Record<string, unknown>).message as string
        : `GitHub request failed with status ${response.status}`;
      const retryAfter = response.headers.get("retry-after");
      const retryAfterMs = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : undefined;
      throw new GithubApiError(response.status, message, {
        status: response.status,
        ...(retryAfterMs !== undefined && Number.isSafeInteger(retryAfterMs) ? { retryAfterMs } : {}),
      });
    }
    return body;
  }
}
