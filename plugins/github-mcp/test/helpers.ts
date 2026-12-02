import test from "node:test";
import assert from "node:assert/strict";
import { GithubApi } from "../src/github_api";

export { test, assert };

/** Route table for the fake fetch implementation. */
export interface FakeRoute {
  match: (url: string, init?: RequestInit) => boolean;
  respond: () => Response | Promise<Response>;
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function createFakeApi(routes: FakeRoute[], now: () => Date = () => new Date("2026-12-02T12:00:00Z")): GithubApi {
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    for (const route of routes) {
      if (route.match(url, init)) {
        return route.respond();
      }
    }
    return jsonResponse({ message: `no fake route for ${url}` }, 404);
  }) as typeof fetch;
  return new GithubApi({ fetchImpl, now, token: "test-token", baseUrl: "https://api.github.test" });
}

export function decodeCursorJson(cursor: string | null | undefined): Record<string, unknown> {
  assert.ok(typeof cursor === "string" && cursor.length > 0);
  return JSON.parse(Buffer.from(cursor as string, "base64url").toString("utf8"));
}

export function encodeCursorJson(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/** Minimal GitHub event feed entry factory. */
export function repoEvent(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    type: "IssuesEvent",
    actor: { login: "alice" },
    repo: { name: "example/playground" },
    created_at: `2026-12-02T11:${(Number(id) % 60).toString().padStart(2, "0")}:00Z`,
    payload: {
      action: "opened",
      issue: { number: 42, title: "sample issue", html_url: "https://github.test/example/playground/issues/42" },
    },
    ...overrides,
  };
}

/** Minimal GitHub workflow run factory. */
export function workflowRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 9001,
    workflow_id: 77,
    name: "ci",
    display_title: "commit title",
    status: "completed",
    conclusion: "success",
    event: "pull_request",
    head_sha: "abcdef1234567890",
    head_branch: "feature-1",
    run_number: 12,
    run_attempt: 1,
    created_at: "2026-12-02T10:00:00Z",
    updated_at: "2026-12-02T10:05:00Z",
    html_url: "https://github.test/example/playground/actions/runs/9001",
    pull_requests: [{ number: 55 }],
    ...overrides,
  };
}

/** Minimal GitHub pull request factory. */
export function pullRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 55,
    state: "open",
    merged: false,
    draft: false,
    title: "add plugin",
    body: "description",
    user: { login: "alice" },
    html_url: "https://github.test/example/playground/pull/55",
    head: { ref: "feature-1", sha: "abcdef1234567890", repo: { full_name: "example/playground" } },
    base: { ref: "main" },
    created_at: "2026-12-01T09:00:00Z",
    updated_at: "2026-12-02T11:30:00Z",
    ...overrides,
  };
}
