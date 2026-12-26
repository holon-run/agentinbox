/**
 * Standard MCP `tools/call` plane: on-demand context queries and outbound
 * reply actions, ported from the daemon's `GithubUxcClient` delivery
 * operations. Agents call these through `holon mcp ...` after waking; the
 * host injects the credential profile, so this layer only speaks plain
 * GitHub REST with the injected token.
 */

import { CallToolResult, invalidParams, PluginRpcError, ToolDescriptor } from "./contract";
import { GithubApi, GithubApiError } from "./github_api";
import { GithubRateLimitError } from "./github_requests";
import { asNumber, asRecord, asString, parseRepoRef, truncateText } from "./shared";
import { PR_ACTIVITY_EVENT_NAME } from "./pr_activity";
import { PR_CHECKS_SETTLED_EVENT_NAME } from "./ci_settled";

export const GITHUB_TOOLS: ToolDescriptor[] = [
  {
    name: "follow_list",
    description: "List read-only follow templates without contacting GitHub.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "follow_expand",
    description: "Expand a PR reference into a follow plan without subscribing or contacting GitHub.",
    inputSchema: { type: "object", required: ["template", "target"], additionalProperties: false,
      properties: { template: { type: "string", enum: ["pr"] }, target: { type: "string" } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_pull_request",
    description:
      "Fetch one pull request with head/base refs, merge state, and labels. Use for context after a github.pr.activity or github.pr.checks_settled event.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["repo", "number"],
      properties: {
        repo: { type: "string", description: "Repository in owner/name form." },
        number: { type: "integer", minimum: 1, description: "Pull request number." },
      },
    },
  },
  {
    name: "add_comment",
    description: "Comment on an issue or pull request conversation. Returns the new commentId when GitHub supplies it.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["repo", "number", "body"],
      properties: {
        repo: { type: "string", description: "Repository in owner/name form." },
        number: { type: "integer", minimum: 1, description: "Issue or pull request number." },
        body: { type: "string", description: "Comment body (Markdown)." },
      },
    },
  },
  {
    name: "reply_to_review_comment",
    description: "Reply to one pull request review comment thread. Returns the new reply's commentId, not the parent ID, when GitHub supplies it.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["repo", "number", "commentId", "body"],
      properties: {
        repo: { type: "string", description: "Repository in owner/name form." },
        number: { type: "integer", minimum: 1, description: "Pull request number." },
        commentId: { type: "integer", minimum: 1, description: "Review comment id to reply to." },
        body: { type: "string", description: "Reply body (Markdown)." },
      },
    },
  },
  {
    name: "update_issue_state",
    description: "Close or reopen an issue or pull request.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["repo", "number", "state"],
      properties: {
        repo: { type: "string", description: "Repository in owner/name form." },
        number: { type: "integer", minimum: 1, description: "Issue or pull request number." },
        state: { type: "string", enum: ["open", "closed"] },
        stateReason: {
          type: "string",
          enum: ["completed", "not_planned", "reopened"],
          description: "Optional close reason for issues.",
        },
      },
    },
  },
  {
    name: "merge_pull_request",
    description: "Merge a pull request.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["repo", "number"],
      properties: {
        repo: { type: "string", description: "Repository in owner/name form." },
        number: { type: "integer", minimum: 1, description: "Pull request number." },
        mergeMethod: { type: "string", enum: ["merge", "squash", "rebase"] },
        commitTitle: { type: "string" },
        commitMessage: { type: "string" },
      },
    },
  },
];

export const NATIVE_GITHUB_TOOL_NAMES: ReadonlySet<string> = new Set(GITHUB_TOOLS.map((tool) => tool.name));

export function isNativeGithubTool(name: string): boolean {
  return NATIVE_GITHUB_TOOL_NAMES.has(name);
}

export function listGithubTools(): ToolDescriptor[] {
  return GITHUB_TOOLS;
}

export async function callGithubTool(
  api: GithubApi,
  name: string,
  rawInput: Record<string, unknown>,
): Promise<CallToolResult> {
  try {
    switch (name) {
      case "follow_list":
        if (Object.keys(rawInput).length) return failure("Expected no arguments");
        return ok({ version: 1, templates: [{ name: "pr", target: "OWNER/REPO#NUMBER" }] });
      case "follow_expand": {
        const match = typeof rawInput.target === "string" &&
          /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/.exec(rawInput.target);
        if (Object.keys(rawInput).length !== 2 || rawInput.template !== "pr" || !match ||
            match[1].length > 512 || match[1].split("/").some(part => part === "." || part === "..") ||
            !Number.isSafeInteger(Number(match[2]))) return failure("Expected pr OWNER/REPO#NUMBER");
        const common = {
          arguments: { repo: match[1], number: Number(match[2]) },
          delivery: "poll", policy: "coalesced", retire_on_terminal: true,
        };
        return ok({ version: 1, subscriptions: [
          { ...common, event_name: PR_ACTIVITY_EVENT_NAME, quiet_window_ms: 60_000, max_hold_ms: 180_000 },
          { ...common, event_name: PR_CHECKS_SETTLED_EVENT_NAME },
        ] });
      }
      case "get_pull_request":
        return ok(normalizePull(api, await toolPull(api, rawInput)));
      case "add_comment":
        return commentResult("comment created", await api.createIssueComment({
          ...toolOwnerRepoNumber(rawInput),
          body: requiredBody(rawInput),
        }));
      case "reply_to_review_comment": {
        const commentId = asNumber(rawInput.commentId);
        if (commentId === undefined || !Number.isInteger(commentId) || commentId <= 0) {
          throw invalidParams("reply_to_review_comment requires a positive integer commentId");
        }
        return commentResult("review comment reply created", await api.replyToReviewComment({
          ...toolOwnerRepoNumber(rawInput),
          commentId,
          body: requiredBody(rawInput),
        }));
      }
      case "update_issue_state": {
        const state = asString(rawInput.state);
        if (state !== "open" && state !== "closed") {
          throw invalidParams("update_issue_state requires state to be open or closed");
        }
        const stateReason = asString(rawInput.stateReason);
        return ok({ status: "sent", note: `issue state set to ${state}` }, await api.updateIssueState({
          ...toolOwnerRepoNumber(rawInput),
          state,
          ...(stateReason ? { stateReason } : {}),
        }));
      }
      case "merge_pull_request": {
        const mergeMethod = asString(rawInput.mergeMethod);
        return ok({ status: "sent", note: "pull request merged" }, await api.mergePullRequest({
          ...toolOwnerRepoNumber(rawInput),
          ...(mergeMethod ? { mergeMethod } : {}),
          ...(asString(rawInput.commitTitle) ? { commitTitle: asString(rawInput.commitTitle) } : {}),
          ...(asString(rawInput.commitMessage) ? { commitMessage: asString(rawInput.commitMessage) } : {}),
        }));
      }
      default:
        throw invalidParams(`unknown tool '${name}'`, { kind: "tool" });
    }
  } catch (error) {
    if (error instanceof PluginRpcError) {
      // Protocol-level argument errors (unknown tool, malformed input) stay
      // JSON-RPC errors; only upstream/tool failures become isError results.
      throw error;
    }
    if (error instanceof GithubRateLimitError) {
      return failure(`${error.message}; retry at ${new Date(error.retryAtMs).toISOString()}`);
    }
    if (error instanceof GithubApiError) {
      return failure(`GitHub request failed (${error.status}): ${error.message}`);
    }
    return failure(error instanceof Error ? error.message : String(error));
  }
}

async function toolPull(api: GithubApi, rawInput: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { owner, repo, number } = toolOwnerRepoNumber(rawInput);
  return api.getPull(owner, repo, number, { fresh: true });
}

function toolOwnerRepoNumber(rawInput: Record<string, unknown>): { owner: string; repo: string; number: number } {
  const { repo, number } = toolRepoNumber(rawInput);
  const { owner, name } = parseRepoRef(repo);
  return { owner, repo: name, number };
}

function normalizePull(api: GithubApi, raw: Record<string, unknown>): Record<string, unknown> {
  void api;
  const head = asRecord(raw.head);
  const base = asRecord(raw.base);
  const user = asRecord(raw.user);
  return {
    number: asNumber(raw.number) ?? null,
    state: asString(raw.state) ?? null,
    merged: typeof raw.merged === "boolean" ? raw.merged : null,
    draft: typeof raw.draft === "boolean" ? raw.draft : null,
    title: asString(raw.title) ?? null,
    body: truncateText(asString(raw.body), 4000),
    author: asString(user.login) ?? null,
    url: asString(raw.html_url) ?? null,
    headBranch: asString(head.ref) ?? null,
    headSha: asString(head.sha) ?? null,
    headRepository: asString(asRecord(head.repo).full_name) ?? null,
    baseBranch: asString(base.ref) ?? null,
    mergeableState: asString(raw.mergeable_state) ?? null,
    labels: Array.isArray(raw.labels)
      ? raw.labels
          .map((value) => asString(asRecord(value).name))
          .filter((value): value is string => Boolean(value))
      : [],
    requestedReviewers: Array.isArray(raw.requested_reviewers)
      ? raw.requested_reviewers
          .map((value) => asString(asRecord(value).login))
          .filter((value): value is string => Boolean(value))
      : [],
  };
}

function toolRepoNumber(rawInput: Record<string, unknown>): { repo: string; number: number } {
  const repo = asString(rawInput.repo);
  if (!repo) {
    throw invalidParams("repo is required");
  }
  parseRepoRef(repo);
  const number = asNumber(rawInput.number);
  if (number === undefined || !Number.isInteger(number) || number <= 0) {
    throw invalidParams("number must be a positive integer");
  }
  return { repo, number };
}

function requiredBody(rawInput: Record<string, unknown>): string {
  const body = asString(rawInput.body);
  if (!body) {
    throw invalidParams("body is required");
  }
  return body;
}

function commentResult(note: string, response: Record<string, unknown>): CallToolResult {
  const commentId = asNumber(response.id);
  return ok({
    status: "sent",
    note,
    ...(commentId !== undefined && Number.isSafeInteger(commentId) && commentId > 0 ? { commentId } : {}),
  }, response);
}

function ok(primary: Record<string, unknown>, response?: Record<string, unknown>): CallToolResult {
  const structured: Record<string, unknown> = { ...primary };
  const htmlUrl = asString(asRecord(response).html_url);
  if (htmlUrl) {
    structured.url = htmlUrl;
  }
  return {
    content: [{ type: "text", text: JSON.stringify(structured) }],
    structuredContent: structured,
  };
}

function failure(message: string): CallToolResult {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}
