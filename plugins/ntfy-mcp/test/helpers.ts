import test from "node:test";
import assert from "node:assert/strict";
import { Config } from "../src/config";
import { NtfyApi } from "../src/ntfy_api";

export { test, assert };

export function config(overrides: Partial<Config> = {}): Config {
  return { base: new URL("https://ntfy.test"), instanceId: "test-instance", topics: ["alerts"], ...overrides };
}

export function message(id: string, time: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, time, event: "message", topic: "alerts", message: `message ${id}`, ...overrides };
}

export function replay(messages: unknown[], options: { truncated?: boolean; status?: number; retryAfter?: string } = {}): Response {
  const body = messages.map((item) => JSON.stringify(item)).join("\n");
  return new Response(body ? `${body}\n` : "", {
    status: options.status ?? 200,
    headers: {
      "content-type": "application/x-ndjson",
      ...(options.truncated ? { "x-messages-truncated": "1" } : {}),
      ...(options.retryAfter ? { "retry-after": options.retryAfter } : {}),
    },
  });
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export interface Route {
  match: (url: URL, init: RequestInit) => boolean;
  respond: (url: URL, init: RequestInit) => Response | Promise<Response>;
}

export interface FakeTransport {
  api: NtfyApi;
  requests: Array<{ url: URL; init: RequestInit }>;
  fetchImpl: typeof fetch;
}

export function transport(routes: Route[], options: { token?: string; base?: URL } = {}): FakeTransport {
  const requests: Array<{ url: URL; init: RequestInit }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof URL ? input : input instanceof Request ? new URL(input.url) : new URL(String(input));
    const requestInit = init ?? {};
    requests.push({ url, init: requestInit });
    for (const route of routes) {
      if (route.match(url, requestInit)) return route.respond(url, requestInit);
    }
    return json({ error: "no fake route" }, 404);
  }) as typeof fetch;
  return {
    api: new NtfyApi({ base: options.base ?? new URL("https://ntfy.test"), token: options.token, fetchImpl }),
    requests,
    fetchImpl,
  };
}

export function sinceOf(url: URL): string | null {
  return url.searchParams.get("since");
}
