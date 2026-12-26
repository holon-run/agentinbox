#!/usr/bin/env node
/**
 * `agentinbox-github-mcp` - standard MCP server for GitHub events and tools.
 *
 * Transport: stdio (newline-delimited JSON-RPC 2.0). Holon's embedded
 * `uxc::mcp::McpClient` connects via `McpEndpoint::Stdio` with literal argv;
 * other standard MCP clients work the same way.
 *
 * Handshake: answers modern `server/discover` (2026-07-28, advertising
 * `io.modelcontextprotocol/events`) and legacy `initialize` fallback.
 *
 * Credential boundary: reads only `GITHUB_TOKEN`/`GH_TOKEN` and optional
 * `GITHUB_API_URL` from the environment the host injected. Never touches
 * `~/.uxc/`, Holon stores, or agent state.
 */

import * as readline from "node:readline";
import { appendFileSync } from "node:fs";
import {
  CallToolResult,
  discoverResult,
  EventDescriptor,
  EventsListResult,
  EventsPollResult,
  replayableConsumptionMeta,
  initializeResult,
  isJsonRpcRequest,
  isNotification,
  JsonRpcError,
  JsonRpcRequest,
  JsonRpcResponse,
  PluginRpcError,
  PollEventsParams,
} from "./contract";
import { GithubApi, GithubApiError } from "./github_api";
import { GithubRateLimitError } from "./github_requests";
import { CI_RUNS_DESCRIPTOR, pollCiRuns } from "./ci_runs";
import { pollChecksSettled, PR_CHECKS_SETTLED_EVENT_NAME } from "./ci_settled";
import { pollPrActivity, PR_ACTIVITY_EVENT_NAME } from "./pr_activity";
import { pollRepoEvents, REPO_EVENTS_EVENT_NAME } from "./repo_events";
import { callGithubTool, isNativeGithubTool, listGithubTools, NATIVE_GITHUB_TOOL_NAMES } from "./tools";
import { createGithubRemoteMcpProxy } from "./remote_mcp";
import type { RemoteMcpProxy } from "./remote_mcp_proxy";
import { asRecord, asString } from "./shared";

/** Diagnostics that must stay traceable without changing the event stream. */
function logPluginDiagnostic(message: string): void {
  process.stderr.write(`agentinbox-github-mcp: ${message}\n`);
}

/**
 * Optional MCP request trace for host-driven verification and connector
 * debugging (#376): when the host sets `AGENTINBOX_MCP_TRACE` to a writable
 * file path, every JSON-RPC request appends one JSON line with the method and,
 * for `events/poll`, the event name, opaque cursor and repository scope.
 * Stdout stays reserved for MCP frames; the trace never includes credentials,
 * tokens or credential material. Appends are best effort: a failing trace
 * path must never break the protocol.
 */
function traceRpcRequest(request: JsonRpcRequest): void {
  const tracePath = process.env.AGENTINBOX_MCP_TRACE;
  if (!tracePath) {
    return;
  }
  const params = asRecord(request.params);
  const entry: Record<string, unknown> = {
    ts: new Date().toISOString(),
    pid: process.pid,
    method: request.method,
  };
  if (request.method === "events/poll") {
    entry.event = asString(params.name) ?? null;
    entry.cursor = params.cursor === undefined ? null : params.cursor;
    entry.repo = asRecord(params.arguments).repo ?? null;
  }
  try {
    appendFileSync(tracePath, `${JSON.stringify(entry)}\n`);
  } catch {
    // Tracing is diagnostic only; protocol handling must proceed.
  }
}

export interface EventPlane {
  descriptor: EventDescriptor;
  poll(
    api: GithubApi,
    argumentsValue: Record<string, unknown>,
    cursor: string | null | undefined,
    options: { maxEvents?: number; maxAgeMs?: number; log?: (message: string) => void },
  ): Promise<{ events: EventsPollResult["events"]; cursor: string | null; hasMore: boolean; nextPollMs: number }>;
}

export const EVENT_PLANES: EventPlane[] = [
  {
    descriptor: {
      name: REPO_EVENTS_EVENT_NAME,
      description:
        "GitHub repository event stream (issues, comments, pull requests, reviews). Polls the public /events feed with the full 100-item page and bounded catch-up (#282), plus /pulls compensation for PR-opened events the feed dropped (#221). When a saturated 3-page scan shares no ID with the committed cursor, a synthetic advisory event reports possibleGap: true with reason repository_window_no_overlap instead of a silent truncation (#390). Review/comment activity is windowed; lifecycle transitions are immediate.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["repo"],
        properties: {
          repo: { type: "string", description: "Repository in owner/name form." },
          eventTypes: {
            type: "array",
            items: { type: "string" },
            description:
              "GitHub event type allowlist for business events. Defaults to IssuesEvent, IssueCommentEvent, PullRequestEvent, PullRequestReviewEvent, PullRequestReviewCommentEvent. The synthetic repository gap diagnostic is not filtered by this allowlist.",
          },
          perPage: { type: "integer", minimum: 1, maximum: 100, description: "Feed page size, default 100." },
          compensatePrOpened: {
            type: "boolean",
            description: "Enable /pulls PR-opened compensation, default true.",
          },
          pollIntervalSecs: { type: "integer", minimum: 5, description: "Poll cadence hint in seconds, default 30." },
        },
      },
      payloadSchema: {
        type: "object",
        properties: {
          repo: { type: "string" },
          eventType: { type: "string" },
          action: { type: "string" },
          number: { type: "integer" },
          isPullRequest: { type: "boolean" },
          author: { type: ["string", "null"] },
          title: { type: ["string", "null"] },
          body: { type: ["string", "null"] },
          url: { type: ["string", "null"] },
          labels: { type: "array", items: { type: "string" } },
          mentions: { type: "array", items: { type: "string" } },
          reviewState: { type: "string" },
          merged: { type: "boolean" },
          synthetic: { type: "boolean" },
          reason: { type: "string" },
          possibleGap: { type: "boolean" },
        },
      },
      delivery: ["poll"],
      _meta: replayableConsumptionMeta(),
    },
    poll: (api, args, cursor, options) => pollRepoEvents(api, args, cursor, options),
  },
  {
    descriptor: {
      name: PR_ACTIVITY_EVENT_NAME,
      description:
        "Activity for one pull request from the repository feed, reconciled against PR comments and reviews. First poll delivers a baseline snapshot; possible feed gaps are reported, and closed/merged events carry lifecycle.terminal so task-scoped subscriptions auto-retire.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["repo", "number"],
        properties: {
          repo: { type: "string", description: "Repository in owner/name form." },
          number: { type: "integer", minimum: 1, description: "Pull request number." },
          eventTypes: { type: "array", items: { type: "string" } },
          ownIssueCommentIds: {
            type: "array",
            uniqueItems: true,
            items: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            description: "IDs of conversation comments this subscriber posted on this PR. Matching creations are recorded without a wake hint.",
          },
          ownReviewCommentIds: {
            type: "array",
            uniqueItems: true,
            items: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            description: "IDs of review-thread comments this subscriber posted on this PR. Matching creations are recorded without a wake hint.",
          },
          pollIntervalSecs: { type: "integer", minimum: 5, description: "Poll cadence hint in seconds, default 30." },
        },
      },
      payloadSchema: {
        type: "object",
        properties: {
          repo: { type: "string" },
          eventType: { type: "string" },
          action: { type: "string" },
          number: { type: "integer" },
          isPullRequest: { type: "boolean" },
          state: { type: "string" },
          merged: { type: "boolean" },
          headSha: { type: "string" },
          headBranch: { type: "string" },
          synthetic: { type: "boolean" },
          reason: { type: "string" },
          possibleGap: { type: "boolean" },
        },
      },
      delivery: ["poll"],
      _meta: replayableConsumptionMeta(),
    },
    poll: (api, args, cursor, options) => pollPrActivity(api, args, cursor, options),
  },
  {
    descriptor: {
      name: PR_CHECKS_SETTLED_EVENT_NAME,
      description:
        "Converged CI outcome for one pull request (#292): derives the expected workflow set from observed run history (or an explicit expectedWorkflowIds barrier), emits only settled outcomes - first actionable failure, all-terminal completion, hard timeout, or PR merged/closed with lifecycle.terminal - and stays silent on intermediate states.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["repo", "number"],
        properties: {
          repo: { type: "string", description: "Repository in owner/name form." },
          number: { type: "integer", minimum: 1, description: "Pull request number." },
          expectedWorkflowIds: {
            type: "array",
            items: { type: "integer", minimum: 1 },
            description:
              "Unique positive workflow IDs defining a hard completion barrier. Omitted: learn by trigger event; if only historical IDs are missing, stable success for 30s settles the observed set only.",
          },
          timeoutSecs: { type: "integer", minimum: 1, description: "Hard timeout for incomplete runs, default 3600." },
          terminalWakeClass: {
            type: "string",
            enum: ["immediate", "record_only"],
            default: "immediate",
            description: "Wake hint for PR merged/closed only. Use record_only if another subscription notifies closure; retirement still applies.",
          },
          pollIntervalSecs: { type: "integer", minimum: 5, description: "Poll cadence hint in seconds, default 30." },
        },
      },
      payloadSchema: {
        type: "object",
        properties: {
          repo: { type: "string" },
          number: { type: "integer" },
          headSha: { type: "string" },
          phase: { type: "string", enum: ["baseline", "first_failure", "settled", "incomplete", "terminal"] },
          reason: { type: "string" },
          summary: { type: "string" },
          complete: { type: "boolean" },
          counts: { type: "object" },
          runs: { type: "array" },
          state: { type: "string" },
          merged: { type: "boolean" },
        },
      },
      delivery: ["poll"],
      _meta: replayableConsumptionMeta(),
    },
    poll: (api, args, cursor, options) => pollChecksSettled(api, args, cursor, options),
  },
  { descriptor: CI_RUNS_DESCRIPTOR, poll: pollCiRuns },
];

export function listEventDescriptors(): EventsListResult {
  return {
    resultType: "complete",
    events: EVENT_PLANES.map((plane) => plane.descriptor),
  };
}

export interface ServerOptions {
  api?: GithubApi;
  /**
   * Optional remote MCP proxy override for tests or custom wiring.
   * When omitted, derived from `env` (or `process.env`) and disabled by default.
   */
  remoteProxy?: RemoteMcpProxy | null;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}

function resolveRemoteProxy(options: ServerOptions): RemoteMcpProxy | null {
  if (options.remoteProxy !== undefined) {
    return options.remoteProxy;
  }
  return createGithubRemoteMcpProxy(options.env ?? process.env, {
    reservedNames: NATIVE_GITHUB_TOOL_NAMES,
    log: options.log ?? logPluginDiagnostic,
  });
}

/** Dispatch one parsed JSON-RPC message; returns null for notifications. */
export async function handleRpcMessage(value: unknown, options: ServerOptions = {}): Promise<JsonRpcResponse | null> {
  if (!isJsonRpcRequest(value)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: JsonRpcError.InvalidRequest, message: "request must be a JSON-RPC 2.0 object" },
    };
  }
  const request = value as JsonRpcRequest;
  if (isNotification(request)) {
    // notifications/initialized and friends are accepted silently.
    return null;
  }
  const api = options.api ?? new GithubApi();
  const remoteProxy = resolveRemoteProxy(options);
  try {
    const result = await dispatchMethod(request, api, remoteProxy);
    return { jsonrpc: "2.0", id: request.id ?? null, result };
  } catch (error) {
    if (error instanceof PluginRpcError) {
      return {
        jsonrpc: "2.0",
        id: request.id ?? null,
        error: { code: error.code, message: error.message, ...(error.data !== undefined ? { data: error.data } : {}) },
      };
    }
    if (error instanceof GithubRateLimitError) {
      return {
        jsonrpc: "2.0",
        id: request.id ?? null,
        error: {
          code: -32000,
          message: error.message,
          data: {
            kind: "github_rate_limited",
            status: error.status,
            retryAt: new Date(error.retryAtMs).toISOString(),
            retryAfterMs: error.retryAfterMs,
          },
        },
      };
    }
    if (error instanceof GithubApiError) {
      return {
        jsonrpc: "2.0",
        id: request.id ?? null,
        error: {
          code: -32000,
          message: `GitHub request failed (${error.status}): ${error.message}`,
          data: { status: error.status },
        },
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      jsonrpc: "2.0",
      id: request.id ?? null,
      error: { code: -32000, message },
    };
  }
}

async function dispatchMethod(
  request: JsonRpcRequest,
  api: GithubApi,
  remoteProxy: RemoteMcpProxy | null,
): Promise<unknown> {
  traceRpcRequest(request);
  switch (request.method) {
    case "server/discover":
      return discoverResult();
    case "initialize":
      return initializeResult(asRecord(request.params).protocolVersion);
    case "ping":
      return {};
    case "tools/list": {
      const nativeTools = listGithubTools();
      if (!remoteProxy) {
        return { tools: nativeTools };
      }
      const remoteTools = await remoteProxy.listTools();
      return { tools: [...nativeTools, ...remoteTools] };
    }
    case "tools/call":
      return dispatchToolsCall(request, api, remoteProxy);
    case "events/list":
      return listEventDescriptors();
    case "events/poll":
      return dispatchEventsPoll(request, api);
    default:
      throw new PluginRpcError(JsonRpcError.MethodNotFound, `Method not found: ${request.method}`);
  }
}

async function dispatchToolsCall(
  request: JsonRpcRequest,
  api: GithubApi,
  remoteProxy: RemoteMcpProxy | null,
): Promise<CallToolResult> {
  const params = asRecord(request.params);
  const name = asString(params.name);
  if (!name) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "tools/call requires params.name");
  }
  const args = params.arguments === undefined ? {} : params.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "tools/call params.arguments must be an object");
  }
  if (isNativeGithubTool(name) || !remoteProxy) {
    return callGithubTool(api, name, args as Record<string, unknown>);
  }
  return remoteProxy.callTool(name, args as Record<string, unknown>);
}

async function dispatchEventsPoll(request: JsonRpcRequest, api: GithubApi): Promise<EventsPollResult> {
  const params = parsePollEventsParams(request.params);
  const plane = EVENT_PLANES.find((entry) => entry.descriptor.name === params.name);
  if (!plane) {
    throw new PluginRpcError(JsonRpcError.EventNotFound, `MCP event '${params.name}' does not exist`, { kind: "event" });
  }
  if (!plane.descriptor.delivery.includes("poll")) {
    throw new PluginRpcError(
      JsonRpcError.UnsupportedDeliveryMode,
      `MCP event '${params.name}' does not support polling`,
      { feature: "deliveryMode", value: "poll" },
    );
  }
  const outcome = await plane.poll(api, params.arguments ?? {}, params.cursor, {
    maxEvents: params.maxEvents,
    maxAgeMs: params.maxAgeMs,
    log: logPluginDiagnostic,
  });
  return {
    resultType: "complete",
    events: outcome.events,
    cursor: outcome.cursor,
    truncated: false,
    hasMore: outcome.hasMore,
    nextPollMs: outcome.nextPollMs,
  };
}

function parsePollEventsParams(raw: unknown): PollEventsParams {
  const record = asRecord(raw);
  const name = asString(record.name);
  if (!name) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "events/poll requires params.name");
  }
  if (record.arguments !== undefined && (typeof record.arguments !== "object" || Array.isArray(record.arguments) || record.arguments === null)) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "events/poll params.arguments must be an object");
  }
  if (record.cursor !== undefined && record.cursor !== null && typeof record.cursor !== "string") {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "events/poll params.cursor must be a string or null");
  }
  const maxEvents = record.maxEvents;
  if (maxEvents !== undefined && (typeof maxEvents !== "number" || !Number.isInteger(maxEvents) || maxEvents < 0)) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "events/poll params.maxEvents must be a non-negative integer");
  }
  const maxAgeMs = record.maxAgeMs;
  if (maxAgeMs !== undefined && (typeof maxAgeMs !== "number" || !Number.isInteger(maxAgeMs) || maxAgeMs < 0)) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "events/poll params.maxAgeMs must be a non-negative integer");
  }
  return {
    name,
    ...(record.arguments !== undefined ? { arguments: record.arguments as Record<string, unknown> } : {}),
    cursor: (record.cursor as string | null | undefined) ?? null,
    ...(maxEvents !== undefined ? { maxEvents } : {}),
    ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
  };
}

/** Line-delimited stdio loop. Exposed for tests and the CLI entrypoint. */
export async function runStdio(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  options: ServerOptions = {},
): Promise<void> {
  const sharedOptions: ServerOptions = {
    ...options,
    api: options.api ?? new GithubApi(),
    remoteProxy: resolveRemoteProxy(options),
  };
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    void (async () => {
      let value: unknown;
      try {
        value = JSON.parse(trimmed);
      } catch {
        writeResponse(output, {
          jsonrpc: "2.0",
          id: null,
          error: { code: JsonRpcError.ParseError, message: "invalid JSON" },
        });
        return;
      }
      const response = await handleRpcMessage(value, sharedOptions);
      if (response) {
        writeResponse(output, response);
      }
    })().catch((error: unknown) => {
      process.stderr.write(`agentinbox-github-mcp: internal error: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  });
  await new Promise<void>((resolve) => {
    rl.on("close", () => resolve());
    input.on("end", () => resolve());
    input.on("error", () => resolve());
  });
}

function writeResponse(output: NodeJS.WritableStream, response: JsonRpcResponse): void {
  output.write(`${JSON.stringify(response)}\n`);
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv.includes("--version")) {
    process.stdout.write(`${require("./contract").SERVER_VERSION}\n`);
    return;
  }
  if (argv.includes("--help")) {
    process.stdout.write(
      [
        "agentinbox-github-mcp - standard MCP server for GitHub events and tools",
        "",
        "Runs a stdio MCP server (protocol 2026-07-28 + io.modelcontextprotocol/events).",
        "",
        "Environment:",
        "  GITHUB_TOKEN / GH_TOKEN             GitHub token injected by the host (optional for public data).",
        "  GITHUB_API_URL                      Base URL override for GitHub Enterprise (default https://api.github.com).",
        "  GITHUB_REMOTE_MCP_ENABLED           Opt-in official remote MCP proxy (default false).",
        "  GITHUB_REMOTE_MCP_TOKEN             Dedicated PAT for official remote MCP (falls back to GITHUB_TOKEN on github.com).",
        "  GITHUB_REMOTE_MCP_URL               Trusted official endpoint override (https://api.githubcopilot.com/mcp/... only).",
        "  GITHUB_REMOTE_MCP_TOOLSETS          Comma-separated remote MCP toolsets (forwarded via X-MCP-Toolsets).",
        "  GITHUB_REMOTE_MCP_TOOLS             Comma-separated remote MCP tool names (forwarded + locally enforced).",
        "  GITHUB_REMOTE_MCP_EXCLUDE_TOOLS     Comma-separated remote MCP tool names to exclude.",
        "  GITHUB_REMOTE_MCP_READONLY          Restrict proxied remote tools to read-only (default true; native tools unaffected).",
        "  GITHUB_REMOTE_MCP_DISCOVERY_TIMEOUT_MS  Discovery timeout in ms (default 5000).",
        "  GITHUB_REMOTE_MCP_CALL_TIMEOUT_MS       Remote tool call timeout in ms (default 15000).",
        "",
      ].join("\n"),
    );
    return;
  }
  void runStdio(process.stdin, process.stdout).catch(() => process.exit(1));
}

if (require.main === module) {
  main();
}
