/**
 * Generic, provider-agnostic Streamable HTTP remote MCP tool proxy.
 *
 * Responsibilities:
 * - Lazy MCP Streamable HTTP session handshake (`initialize` + `notifications/initialized`)
 * - Bounded, paginated `tools/list` discovery with caching and in-flight coalescing
 * - Deterministic tool-name mapping with native/reserved-name collision protection
 * - Local policy enforcement (allowlist, denylist, fail-closed read-only check) on BOTH
 *   `tools/list` and direct `tools/call`
 * - Enforced discovery/call timeouts, secret redaction, and strict non-replay on uncertain
 *   or non-read-only tool calls
 *
 * Provider-specific endpoint trust rules, credential resolution, and custom HTTP headers
 * (such as GitHub's `X-MCP-*` headers) live outside this module.
 */

import { CallToolResult, invalidParams, ToolAnnotations, ToolDescriptor } from "./contract";
import { asBoolean, asRecord, asString } from "./shared";

const DEFAULT_PROTOCOL_VERSION = "2025-11-25";
const DEFAULT_DISCOVERY_TIMEOUT_MS = 5_000;
const DEFAULT_CALL_TIMEOUT_MS = 15_000;
const DEFAULT_DISCOVERY_CACHE_TTL_MS = 60_000;
const DEFAULT_MAX_DISCOVERY_PAGES = 20;
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

export interface RemoteMcpPolicy {
  /** Explicit allowlist of upstream tool names. */
  allowTools?: ReadonlySet<string>;
  /** Explicit denylist of upstream tool names. Takes precedence over everything else. */
  excludeTools?: ReadonlySet<string>;
  /**
   * When true, only upstream tools explicitly annotated with
   * `annotations.readOnlyHint === true` and `annotations.destructiveHint !== true`
   * are exposed and callable.
   */
  readOnly: boolean;
  /**
   * When false and `allowTools` is set, only upstream tools in `allowTools` are admitted.
   * When true (for example, upstream toolsets are also enabled), discovered tools outside
   * `allowTools` may still be admitted if they satisfy all other local checks.
   */
  allowDiscoveredOutsideAllowTools?: boolean;
  /** Optional provider-specific predicate checked against each discovered tool. */
  allowToolPredicate?: (tool: RemoteToolDescriptor) => boolean;
}

export interface RemoteToolDescriptor extends ToolDescriptor {
  _meta?: Record<string, unknown>;
}

export interface RemoteMcpAuthGuidance {
  /** Actionable, sanitized hint appended to auth errors (never contains secrets). */
  hint?: string;
}

export interface RemoteMcpProxyOptions {
  /** Human-readable provider label used in diagnostics/errors (e.g. "GitHub remote MCP"). */
  providerName: string;
  /** Validated remote MCP HTTP endpoint URL. */
  endpointUrl: string;
  /** Static non-secret HTTP headers sent to the remote MCP endpoint (e.g. X-MCP-*). */
  headers?: Record<string, string>;
  /** Bearer token supplier. Returns null when unavailable (handled by configError). */
  bearerToken: string | null;
  /**
   * Optional configuration/trust-boundary error. When set, the proxy never initiates
   * any upstream network request: `listTools()` logs once and returns `[]`, and
   * `callTool()` denies unauthorized names first and otherwise returns a sanitized error.
   */
  configError?: string | null;
  /** Local authorization policy enforced on both `tools/list` and `tools/call`. */
  policy: RemoteMcpPolicy;
  /** Native/reserved exposed tool names that remote tools must never overwrite. */
  reservedNames: ReadonlySet<string>;
  /** Stable mapping from upstream tool name to exposed tool name (default: identity). */
  mapToolName?: (upstreamName: string) => string;
  /** Inverse mapping used to check static policy before discovery (default: identity). */
  unmapToolName?: (exposedName: string) => string | null;
  /** Client identity sent in MCP `initialize`. */
  clientInfo: { name: string; version: string };
  /** Actionable auth failure hint (e.g. how to configure a dedicated PAT). */
  authGuidance?: RemoteMcpAuthGuidance;
  discoveryTimeoutMs?: number;
  callTimeoutMs?: number;
  discoveryCacheTtlMs?: number;
  maxDiscoveryPages?: number;
  maxResponseBytes?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (message: string) => void;
}

export interface RemoteMcpProxy {
  listTools(): Promise<ToolDescriptor[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
  resetCache(): void;
}

interface CatalogEntry {
  exposedName: string;
  upstreamName: string;
  descriptor: ToolDescriptor;
  readOnly: boolean;
}

class RemoteMcpError extends Error {
  constructor(
    readonly kind: "auth" | "timeout" | "transport" | "http" | "protocol" | "session_expired",
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "RemoteMcpError";
  }
}

export function isExplicitReadOnlyTool(tool: { annotations?: ToolAnnotations }): boolean {
  return tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true;
}

export function redactSecretText(text: string, secrets: readonly string[]): string {
  let sanitized = text;
  for (const secret of secrets) {
    if (!secret) {
      continue;
    }
    sanitized = sanitized.replaceAll(secret, "[redacted]");
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) {
      sanitized = sanitized.replaceAll(encoded, "[redacted]");
    }
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    if (jsonEscaped !== secret) {
      sanitized = sanitized.replaceAll(jsonEscaped, "[redacted]");
    }
  }
  return sanitized;
}

function redactUnknown(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") {
    return redactSecretText(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, secrets));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactUnknown(entry, secrets);
    }
    return out;
  }
  return value;
}

export function createRemoteMcpProxy(options: RemoteMcpProxyOptions): RemoteMcpProxy {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? (() => {});
  const mapToolName = options.mapToolName ?? ((name: string) => name);
  const unmapToolName = options.unmapToolName ?? ((name: string) => name);
  const discoveryTimeoutMs = options.discoveryTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  const callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const discoveryCacheTtlMs = options.discoveryCacheTtlMs ?? DEFAULT_DISCOVERY_CACHE_TTL_MS;
  const maxDiscoveryPages = options.maxDiscoveryPages ?? DEFAULT_MAX_DISCOVERY_PAGES;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const secrets = options.bearerToken ? [options.bearerToken] : [];

  let nextRpcId = 1;
  let sessionId: string | null = null;
  let protocolVersion = DEFAULT_PROTOCOL_VERSION;
  let initialized = false;
  let initializing: Promise<void> | null = null;
  let cachedCatalog: { entries: Map<string, CatalogEntry>; expiresAt: number } | null = null;
  let discovering: Promise<Map<string, CatalogEntry>> | null = null;
  let loggedConfigError = false;

  function sanitize(text: string): string {
    return redactSecretText(text, secrets);
  }

  function isStaticNameDenied(exposedName: string): boolean {
    if (options.reservedNames.has(exposedName)) {
      return true;
    }
    const upstreamName = unmapToolName(exposedName);
    if (!upstreamName) {
      return true;
    }
    if (options.policy.excludeTools?.has(upstreamName)) {
      return true;
    }
    if (
      options.policy.allowTools &&
      !options.policy.allowDiscoveredOutsideAllowTools &&
      !options.policy.allowTools.has(upstreamName)
    ) {
      return true;
    }
    return false;
  }

  function isDiscoveredToolAllowed(tool: RemoteToolDescriptor): { allowed: boolean; reason?: string } {
    if (options.policy.excludeTools?.has(tool.name)) {
      return { allowed: false, reason: "excluded" };
    }
    if (options.policy.readOnly && !isExplicitReadOnlyTool(tool)) {
      return { allowed: false, reason: "not_read_only" };
    }
    const explicitlyAllowed = options.policy.allowTools?.has(tool.name) ?? false;
    if (options.policy.allowTools && !options.policy.allowDiscoveredOutsideAllowTools && !explicitlyAllowed) {
      return { allowed: false, reason: "not_in_allowlist" };
    }
    if (!explicitlyAllowed && options.policy.allowToolPredicate && !options.policy.allowToolPredicate(tool)) {
      return { allowed: false, reason: "predicate_denied" };
    }
    return { allowed: true };
  }

  function buildHeaders(activeSessionId: string | null): Record<string, string> {
    const headers: Record<string, string> = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": protocolVersion,
      "user-agent": `${options.clientInfo.name}/${options.clientInfo.version}`,
      ...(options.headers ?? {}),
    };
    if (options.bearerToken) {
      headers.authorization = `Bearer ${options.bearerToken}`;
    }
    if (activeSessionId) {
      headers["mcp-session-id"] = activeSessionId;
    }
    return headers;
  }

  async function rpcPost(
    method: string,
    params: Record<string, unknown> | undefined,
    deadlineMs: number,
    opts: { isNotification?: boolean; includeSession?: boolean } = {},
  ): Promise<{ result?: unknown; error?: { code?: number; message?: string; data?: unknown } } | null> {
    const remainingMs = deadlineMs - now();
    if (remainingMs <= 0) {
      throw new RemoteMcpError("timeout", `${options.providerName} ${method} timed out`);
    }
    const id = opts.isNotification ? undefined : nextRpcId++;
    const payload: Record<string, unknown> = {
      jsonrpc: "2.0",
      method,
      ...(id !== undefined ? { id } : {}),
      ...(params !== undefined ? { params } : {}),
    };

    const usedSessionId = opts.includeSession === false ? null : sessionId;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingMs);
    try {
      let response: Response;
      try {
        response = await fetchImpl(options.endpointUrl, {
          method: "POST",
          headers: buildHeaders(usedSessionId),
          redirect: "error",
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted || isAbortError(error)) {
          throw new RemoteMcpError("timeout", `${options.providerName} ${method} timed out after ${remainingMs}ms`);
        }
        throw new RemoteMcpError("transport", `${options.providerName} request failed: transport unavailable`);
      }

      const returnedSessionId = response.headers.get("mcp-session-id")?.trim();
      if (response.ok && returnedSessionId && (usedSessionId === null || usedSessionId === sessionId)) {
        sessionId = returnedSessionId;
      }

      if (opts.isNotification) {
        void response.body?.cancel().catch(() => {});
        return null;
      }

      if (response.status === 401 || response.status === 403) {
        const detail = await readSanitizedErrorDetail(response, controller.signal);
        throw new RemoteMcpError(
          "auth",
          `${options.providerName} authentication failed (${response.status})${detail ? `: ${detail}` : ""}`,
          response.status,
        );
      }

      if (response.status === 404 && usedSessionId !== null) {
        void response.body?.cancel().catch(() => {});
        invalidateSessionIfMatching(usedSessionId);
        throw new RemoteMcpError("session_expired", `${options.providerName} session expired (404)`, 404);
      }

      if (!response.ok) {
        const detail = await readSanitizedErrorDetail(response, controller.signal);
        if (response.status === 400 && /authorization|bearer|token/i.test(detail)) {
          throw new RemoteMcpError(
            "auth",
            `${options.providerName} rejected credentials (${response.status}): ${detail}`,
            response.status,
          );
        }
        throw new RemoteMcpError(
          "http",
          `${options.providerName} HTTP error (${response.status})${detail ? `: ${detail}` : ""}`,
          response.status,
        );
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("text/event-stream")) {
        return await parseSseRpcResponse(response, id!, controller.signal);
      }
      return await parseJsonRpcResponse(response, id!, controller.signal);
    } catch (error) {
      if (error instanceof RemoteMcpError) {
        throw error;
      }
      if (controller.signal.aborted || isAbortError(error)) {
        throw new RemoteMcpError("timeout", `${options.providerName} ${method} timed out`);
      }
      throw new RemoteMcpError("transport", `${options.providerName} request failed`);
    } finally {
      clearTimeout(timer);
    }
  }

  async function readChunkWithAbort(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    signal: AbortSignal,
  ): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>> {
    if (signal.aborted) {
      throw new RemoteMcpError("timeout", `${options.providerName} response timed out`);
    }
    return await new Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>>((resolve, reject) => {
      const onAbort = () => {
        void reader.cancel().catch(() => {});
        reject(new RemoteMcpError("timeout", `${options.providerName} response timed out`));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      reader.read().then(
        (result) => {
          signal.removeEventListener("abort", onAbort);
          resolve(result);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  async function readBoundedText(response: Response, signal: AbortSignal): Promise<string> {
    if (!response.body) {
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > maxResponseBytes) {
        throw new RemoteMcpError("protocol", `${options.providerName} response exceeded size limit`);
      }
      return text;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await readChunkWithAbort(reader, signal);
        if (done) {
          break;
        }
        if (value) {
          total += value.byteLength;
          if (total > maxResponseBytes) {
            void reader.cancel().catch(() => {});
            throw new RemoteMcpError("protocol", `${options.providerName} response exceeded size limit`);
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  async function readSanitizedErrorDetail(response: Response, signal: AbortSignal): Promise<string> {
    try {
      const raw = (await readBoundedText(response, signal)).trim();
      if (!raw) {
        return "";
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        const record = asRecord(parsed);
        const msg = asString(record.message) ?? asString(asRecord(record.error).message);
        if (msg) {
          return sanitize(msg).slice(0, 300);
        }
      } catch {
        // Plain text error body.
      }
      return sanitize(raw.replace(/\s+/g, " ")).slice(0, 300);
    } catch {
      return "";
    }
  }

  async function parseJsonRpcResponse(
    response: Response,
    expectedId: number,
    signal: AbortSignal,
  ): Promise<{ result?: unknown; error?: { code?: number; message?: string; data?: unknown } }> {
    const text = await readBoundedText(response, signal);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new RemoteMcpError("protocol", `${options.providerName} returned invalid JSON`);
    }
    const matched = extractMatchingRpcFrame(parsed, expectedId);
    if (!matched) {
      throw new RemoteMcpError("protocol", `${options.providerName} returned an unexpected JSON-RPC payload`);
    }
    return matched;
  }

  async function parseSseRpcResponse(
    response: Response,
    expectedId: number,
    signal: AbortSignal,
  ): Promise<{ result?: unknown; error?: { code?: number; message?: string; data?: unknown } }> {
    if (!response.body) {
      throw new RemoteMcpError("protocol", `${options.providerName} returned an empty SSE stream`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let totalBytes = 0;

    const tryConsumeEvent = (rawEvent: string) => {
      const dataLines: string[] = [];
      for (const line of rawEvent.split(/\r?\n/)) {
        if (!line || line.startsWith(":")) {
          continue;
        }
        if (line.startsWith("data:")) {
          const rest = line.slice(5);
          dataLines.push(rest.startsWith(" ") ? rest.slice(1) : rest);
        }
      }
      if (dataLines.length === 0) {
        return null;
      }
      const dataText = dataLines.join("\n").trim();
      if (!dataText || dataText === "[DONE]") {
        return null;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(dataText);
      } catch {
        return null;
      }
      return extractMatchingRpcFrame(parsed, expectedId);
    };

    try {
      for (;;) {
        const { done, value } = await readChunkWithAbort(reader, signal);
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxResponseBytes) {
            void reader.cancel().catch(() => {});
            throw new RemoteMcpError("protocol", `${options.providerName} SSE stream exceeded size limit`);
          }
          buffer += decoder.decode(value, { stream: true });
          for (;;) {
            const sepMatch = /\r?\n\r?\n/.exec(buffer);
            if (!sepMatch) {
              break;
            }
            const rawEvent = buffer.slice(0, sepMatch.index);
            buffer = buffer.slice(sepMatch.index + sepMatch[0].length);
            const matched = tryConsumeEvent(rawEvent);
            if (matched) {
              void reader.cancel().catch(() => {});
              return matched;
            }
          }
        }
        if (done) {
          buffer += decoder.decode();
          if (buffer.trim()) {
            const matched = tryConsumeEvent(buffer);
            if (matched) {
              return matched;
            }
          }
          break;
        }
      }
    } finally {
      reader.releaseLock();
    }
    throw new RemoteMcpError("protocol", `${options.providerName} SSE stream ended without a matching JSON-RPC response`);
  }

  function resetSession(): void {
    initialized = false;
    sessionId = null;
  }

  /**
   * Clear session state only if it still matches the expired session ID so a
   * delayed 404 from an older request cannot wipe a concurrently refreshed session.
   */
  function invalidateSessionIfMatching(staleSessionId: string): void {
    if (sessionId === staleSessionId) {
      resetSession();
    }
  }

  async function ensureInitialized(deadlineMs: number): Promise<void> {
    if (initialized) {
      return;
    }
    if (!initializing) {
      initializing = (async () => {
        const frame = await rpcPost(
          "initialize",
          {
            protocolVersion: DEFAULT_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: options.clientInfo,
          },
          deadlineMs,
          { includeSession: false },
        );
        if (!frame || frame.error) {
          const msg = sanitize(frame?.error?.message ?? "initialize failed");
          throw new RemoteMcpError("protocol", `${options.providerName} initialize error: ${msg}`);
        }
        const negotiated = asString(asRecord(frame.result).protocolVersion);
        if (negotiated) {
          protocolVersion = negotiated;
        }
        initialized = true;
        // Best-effort MCP notifications/initialized; do not fail if server ignores notifications.
        try {
          await rpcPost("notifications/initialized", undefined, deadlineMs, {
            isNotification: true,
            includeSession: true,
          });
        } catch {
          // Non-fatal per Streamable HTTP compatibility.
        }
      })().finally(() => {
        initializing = null;
      });
    }
    return initializing;
  }

  async function discoverCatalog(): Promise<Map<string, CatalogEntry>> {
    if (options.configError) {
      throw new RemoteMcpError("protocol", options.configError);
    }
    const current = now();
    if (cachedCatalog && discoveryCacheTtlMs > 0 && cachedCatalog.expiresAt > current) {
      return cachedCatalog.entries;
    }
    if (!discovering) {
      discovering = (async () => {
        const deadlineMs = now() + discoveryTimeoutMs;
        await ensureInitialized(deadlineMs);

        const catalog = new Map<string, CatalogEntry>();
        const seenCursors = new Set<string>();
        const seenExposedToUpstream = new Map<string, string>();
        let cursor: string | undefined;

        for (let page = 0; page < maxDiscoveryPages; page += 1) {
          let frame: { result?: unknown; error?: { code?: number; message?: string; data?: unknown } } | null;
          try {
            frame = await rpcPost("tools/list", cursor ? { cursor } : {}, deadlineMs);
          } catch (error) {
            if (error instanceof RemoteMcpError && error.kind === "session_expired" && page === 0) {
              await ensureInitialized(deadlineMs);
              frame = await rpcPost("tools/list", {}, deadlineMs);
            } else {
              throw error;
            }
          }
          if (!frame || frame.error) {
            const msg = sanitize(frame?.error?.message ?? "tools/list failed");
            throw new RemoteMcpError("protocol", `${options.providerName} tools/list error: ${msg}`);
          }
          const result = asRecord(frame.result);
          if (!Array.isArray(result.tools)) {
            throw new RemoteMcpError("protocol", `${options.providerName} tools/list returned non-array tools`);
          }
          for (const rawTool of result.tools) {
            const parsed = parseRemoteToolDescriptor(rawTool);
            if (!parsed) {
              continue;
            }
            const exposedName = mapToolName(parsed.name);
            if (!exposedName || options.reservedNames.has(exposedName)) {
              log(`remote MCP skipped tool '${parsed.name}' because '${exposedName}' collides with a native tool`);
              continue;
            }
            const previousUpstream = seenExposedToUpstream.get(exposedName);
            if (previousUpstream !== undefined) {
              if (previousUpstream !== parsed.name) {
                catalog.delete(exposedName);
                log(
                  `remote MCP dropped ambiguous mapped name '${exposedName}' shared by '${previousUpstream}' and '${parsed.name}'`,
                );
              } else {
                log(`remote MCP skipped duplicate tool '${exposedName}' returned during pagination`);
              }
              continue;
            }
            seenExposedToUpstream.set(exposedName, parsed.name);
            const verdict = isDiscoveredToolAllowed(parsed);
            if (!verdict.allowed) {
              continue;
            }
            const descriptor: ToolDescriptor = {
              name: exposedName,
              description: parsed.description,
              inputSchema: parsed.inputSchema,
              ...(parsed.annotations ? { annotations: parsed.annotations } : {}),
            };
            catalog.set(exposedName, {
              exposedName,
              upstreamName: parsed.name,
              descriptor,
              readOnly: isExplicitReadOnlyTool(parsed),
            });
          }

          const nextCursor = asString(result.nextCursor);
          if (!nextCursor) {
            break;
          }
          if (seenCursors.has(nextCursor)) {
            throw new RemoteMcpError("protocol", `${options.providerName} tools/list cursor cycle detected`);
          }
          if (page + 1 >= maxDiscoveryPages) {
            throw new RemoteMcpError(
              "protocol",
              `${options.providerName} tools/list exceeded max page limit (${maxDiscoveryPages})`,
            );
          }
          seenCursors.add(nextCursor);
          cursor = nextCursor;
        }

        if (discoveryCacheTtlMs > 0) {
          cachedCatalog = { entries: catalog, expiresAt: now() + discoveryCacheTtlMs };
        }
        return catalog;
      })().finally(() => {
        discovering = null;
      });
    }
    return discovering;
  }

  function formatAuthError(error: RemoteMcpError): CallToolResult {
    const hint = options.authGuidance?.hint ? ` ${options.authGuidance.hint}` : "";
    const message = sanitize(`${error.message}.${hint}`).trim();
    return {
      isError: true,
      content: [{ type: "text", text: message }],
      structuredContent: {
        ok: false,
        kind: "auth_error",
        ...(error.status !== undefined ? { status: error.status } : {}),
        message,
      },
    };
  }

  function formatCallFailure(entry: CatalogEntry, error: RemoteMcpError): CallToolResult {
    if (error.kind === "auth") {
      return formatAuthError(error);
    }
    if (!entry.readOnly) {
      const reason = error.kind === "timeout" ? "timeout" : error.kind;
      const message = sanitize(
        `${options.providerName} call to '${entry.exposedName}' failed with uncertain outcome (${reason}); ` +
          `the plugin did not automatically retry this non-read-only operation. Verify upstream state before retrying.`,
      );
      return {
        isError: true,
        content: [{ type: "text", text: message }],
        structuredContent: {
          ok: false,
          outcome: "unknown",
          retried: false,
          tool: entry.exposedName,
          reason,
          message,
        },
      };
    }
    const message = sanitize(error.message);
    return {
      isError: true,
      content: [{ type: "text", text: message }],
      structuredContent: {
        ok: false,
        outcome: error.kind === "timeout" ? "timed_out" : "failed",
        retried: false,
        tool: entry.exposedName,
        reason: error.kind,
        message,
      },
    };
  }

  return {
    async listTools(): Promise<ToolDescriptor[]> {
      if (options.configError) {
        if (!loggedConfigError) {
          loggedConfigError = true;
          log(sanitize(`remote MCP disabled due to configuration boundary: ${options.configError}`));
        }
        return [];
      }
      try {
        const catalog = await discoverCatalog();
        return Array.from(catalog.values(), (entry) => entry.descriptor);
      } catch (error) {
        const detail = error instanceof Error ? sanitize(error.message) : "discovery failed";
        log(`remote MCP tools/list unavailable (native tools and events unaffected): ${detail}`);
        return [];
      }
    },

    async callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
      // Static policy enforcement runs BEFORE any network or credential check so
      // unauthorized direct calls are always rejected locally with zero upstream traffic.
      if (isStaticNameDenied(name)) {
        throw invalidParams(`remote tool '${name}' is not authorized by local policy`, {
          kind: "tool",
          reason: "policy_denied",
        });
      }

      if (options.configError) {
        const message = sanitize(options.configError);
        return {
          isError: true,
          content: [{ type: "text", text: message }],
          structuredContent: { ok: false, kind: "config_error", message },
        };
      }

      let catalog: Map<string, CatalogEntry>;
      try {
        catalog = await discoverCatalog();
      } catch (error) {
        if (error instanceof RemoteMcpError && error.kind === "auth") {
          return formatAuthError(error);
        }
        const detail = error instanceof Error ? sanitize(error.message) : "upstream discovery failed";
        return {
          isError: true,
          content: [{ type: "text", text: detail }],
          structuredContent: { ok: false, kind: "discovery_failed", message: detail },
        };
      }

      const entry = catalog.get(name);
      if (!entry) {
        throw invalidParams(`remote tool '${name}' is not authorized or not exposed by upstream`, {
          kind: "tool",
          reason: "policy_denied",
        });
      }

      // Defense in depth: re-check read-only policy right before forwarding.
      if (options.policy.readOnly && !entry.readOnly) {
        throw invalidParams(`remote tool '${name}' is blocked by read-only policy`, {
          kind: "tool",
          reason: "policy_denied",
        });
      }

      const deadlineMs = now() + callTimeoutMs;
      let frame: { result?: unknown; error?: { code?: number; message?: string; data?: unknown } } | null;
      try {
        await ensureInitialized(deadlineMs);
        frame = await rpcPost(
          "tools/call",
          { name: entry.upstreamName, arguments: args },
          deadlineMs,
        );
      } catch (error) {
        // Explicit expired-session recovery is permitted ONLY once and ONLY for explicitly read-only tools.
        // Non-read-only or uncertain operations are NEVER automatically replayed (their stale session has
        // already been invalidated in `rpcPost` so the next independent call can re-initialize).
        if (error instanceof RemoteMcpError && error.kind === "session_expired" && entry.readOnly) {
          try {
            await ensureInitialized(deadlineMs);
            frame = await rpcPost(
              "tools/call",
              { name: entry.upstreamName, arguments: args },
              deadlineMs,
            );
          } catch (retryError) {
            const normalized =
              retryError instanceof RemoteMcpError
                ? retryError
                : new RemoteMcpError("transport", `${options.providerName} request failed`);
            return formatCallFailure(entry, normalized);
          }
        } else {
          const normalized =
            error instanceof RemoteMcpError
              ? error
              : new RemoteMcpError("transport", `${options.providerName} request failed`);
          return formatCallFailure(entry, normalized);
        }
      }

      if (!frame) {
        return formatCallFailure(
          entry,
          new RemoteMcpError("protocol", `${options.providerName} returned an empty response`),
        );
      }

      if (frame.error) {
        const message = sanitize(
          `${options.providerName} tool '${entry.exposedName}' failed` +
            `${typeof frame.error.code === "number" ? ` (${frame.error.code})` : ""}: ` +
            `${frame.error.message ?? "upstream JSON-RPC error"}`,
        );
        return {
          isError: true,
          content: [{ type: "text", text: message }],
          structuredContent: {
            ok: false,
            tool: entry.exposedName,
            ...(typeof frame.error.code === "number" ? { code: frame.error.code } : {}),
            message,
          },
        };
      }

      const normalized = normalizeToolCallResult(frame.result, secrets);
      if (!normalized) {
        return formatCallFailure(
          entry,
          new RemoteMcpError("protocol", `${options.providerName} returned an invalid CallToolResult payload`),
        );
      }
      return normalized;
    },

    resetCache(): void {
      cachedCatalog = null;
      resetSession();
    },
  };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

function extractMatchingRpcFrame(
  raw: unknown,
  expectedId: number,
): { result?: unknown; error?: { code?: number; message?: string; data?: unknown } } | null {
  const candidates = Array.isArray(raw) ? raw : [raw];
  for (const item of candidates) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const record = item as Record<string, unknown>;
    if (record.jsonrpc !== "2.0" || record.id !== expectedId) {
      continue;
    }
    if ("error" in record && record.error && typeof record.error === "object" && !Array.isArray(record.error)) {
      const err = record.error as Record<string, unknown>;
      return {
        error: {
          ...(typeof err.code === "number" ? { code: err.code } : {}),
          ...(typeof err.message === "string" ? { message: err.message } : {}),
          ...("data" in err ? { data: err.data } : {}),
        },
      };
    }
    if ("result" in record) {
      return { result: record.result };
    }
  }
  return null;
}

function parseRemoteToolDescriptor(raw: unknown): RemoteToolDescriptor | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const name = asString(record.name);
  if (!name) {
    return null;
  }
  const description = typeof record.description === "string" ? record.description : "";
  const rawSchema = record.inputSchema;
  const inputSchema =
    rawSchema && typeof rawSchema === "object" && !Array.isArray(rawSchema)
      ? (rawSchema as Record<string, unknown>)
      : { type: "object", properties: {} };

  let annotations: ToolAnnotations | undefined;
  if (record.annotations && typeof record.annotations === "object" && !Array.isArray(record.annotations)) {
    const ann = record.annotations as Record<string, unknown>;
    const parsedAnn: ToolAnnotations = {};
    if (typeof ann.title === "string") parsedAnn.title = ann.title;
    if (typeof ann.readOnlyHint === "boolean") parsedAnn.readOnlyHint = ann.readOnlyHint;
    if (typeof ann.destructiveHint === "boolean") parsedAnn.destructiveHint = ann.destructiveHint;
    if (typeof ann.idempotentHint === "boolean") parsedAnn.idempotentHint = ann.idempotentHint;
    if (typeof ann.openWorldHint === "boolean") parsedAnn.openWorldHint = ann.openWorldHint;
    if (Object.keys(parsedAnn).length > 0) {
      annotations = parsedAnn;
    }
  }

  const meta =
    record._meta && typeof record._meta === "object" && !Array.isArray(record._meta)
      ? (record._meta as Record<string, unknown>)
      : undefined;

  return {
    name,
    description,
    inputSchema,
    ...(annotations ? { annotations } : {}),
    ...(meta ? { _meta: meta } : {}),
  };
}

function normalizeContentBlock(
  item: unknown,
  secrets: readonly string[],
): { type: "text"; text: string } | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return null;
  }
  const block = item as Record<string, unknown>;
  switch (block.type) {
    case "text": {
      if (typeof block.text !== "string") {
        return null;
      }
      return { type: "text", text: redactSecretText(block.text, secrets) };
    }
    case "image":
    case "audio": {
      if (
        typeof block.data !== "string" ||
        block.data.length === 0 ||
        typeof block.mimeType !== "string" ||
        block.mimeType.length === 0
      ) {
        return null;
      }
      return { type: "text", text: redactSecretText(JSON.stringify(block), secrets) };
    }
    case "resource": {
      if (!block.resource || typeof block.resource !== "object" || Array.isArray(block.resource)) {
        return null;
      }
      const res = block.resource as Record<string, unknown>;
      if (typeof res.uri !== "string" || res.uri.length === 0) {
        return null;
      }
      if (res.mimeType !== undefined && typeof res.mimeType !== "string") {
        return null;
      }
      const hasText = res.text !== undefined;
      const hasBlob = res.blob !== undefined;
      if (hasText === hasBlob) {
        return null;
      }
      if (hasText && typeof res.text !== "string") {
        return null;
      }
      if (hasBlob && typeof res.blob !== "string") {
        return null;
      }
      if (typeof res.text === "string") {
        return { type: "text", text: redactSecretText(res.text, secrets) };
      }
      return { type: "text", text: redactSecretText(JSON.stringify(block), secrets) };
    }
    case "resource_link": {
      if (
        typeof block.uri !== "string" ||
        block.uri.length === 0 ||
        typeof block.name !== "string" ||
        block.name.length === 0
      ) {
        return null;
      }
      if (block.title !== undefined && typeof block.title !== "string") return null;
      if (block.description !== undefined && typeof block.description !== "string") return null;
      if (block.mimeType !== undefined && typeof block.mimeType !== "string") return null;
      if (block.size !== undefined && (typeof block.size !== "number" || !Number.isFinite(block.size) || block.size < 0)) {
        return null;
      }
      return { type: "text", text: redactSecretText(JSON.stringify(block), secrets) };
    }
    default:
      return null;
  }
}

function normalizeToolCallResult(raw: unknown, secrets: readonly string[]): CallToolResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.content)) {
    return null;
  }
  if (record.isError !== undefined && typeof record.isError !== "boolean") {
    return null;
  }
  if (
    record.structuredContent !== undefined &&
    (!record.structuredContent || typeof record.structuredContent !== "object" || Array.isArray(record.structuredContent))
  ) {
    return null;
  }

  const content: Array<{ type: "text"; text: string }> = [];
  for (const item of record.content) {
    const normalizedBlock = normalizeContentBlock(item, secrets);
    if (!normalizedBlock) {
      return null;
    }
    content.push(normalizedBlock);
  }
  const structuredContent =
    record.structuredContent !== undefined
      ? (redactUnknown(record.structuredContent, secrets) as Record<string, unknown>)
      : undefined;

  const isError = asBoolean(record.isError);
  return {
    content,
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    ...(isError !== undefined ? { isError } : {}),
  };
}
