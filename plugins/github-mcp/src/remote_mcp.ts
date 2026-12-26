/**
 * GitHub-specific configuration, trust boundary, and credential resolution
 * for the opt-in official Remote GitHub MCP Server proxy.
 *
 * Generic Streamable HTTP MCP discovery, pagination, policy filtering,
 * timeouts, and non-replay call forwarding live in `./remote_mcp_proxy`.
 *
 * Security & trust boundaries:
 * - Disabled by default (`GITHUB_REMOTE_MCP_ENABLED` must be explicitly truthy).
 * - Credentials are ONLY sent to the trusted official endpoint
 *   (`https://api.githubcopilot.com/mcp` or `/mcp/...` subpaths, HTTPS only, no redirects).
 * - Never sends a custom `GITHUB_API_URL` (GHES) token to `api.githubcopilot.com`.
 * - Never implicitly sends incompatible GitHub App installation / Actions tokens (`ghs_*`)
 *   inherited from `GITHUB_TOKEN`/`GH_TOKEN`; instructs the operator to configure
 *   `GITHUB_REMOTE_MCP_TOKEN` instead.
 * - `GITHUB_REMOTE_MCP_READONLY` defaults to `true` and applies ONLY to proxied remote
 *   MCP tools; native `plugins/github-mcp` tools are unaffected and remain controlled by
 *   host-level tool grants.
 */

import { SERVER_NAME, SERVER_VERSION } from "./contract";
import {
  createRemoteMcpProxy,
  RemoteMcpPolicy,
  RemoteMcpProxy,
  RemoteToolDescriptor,
} from "./remote_mcp_proxy";
import { asString } from "./shared";

export const OFFICIAL_GITHUB_REMOTE_MCP_URL = "https://api.githubcopilot.com/mcp/";
const TRUSTED_REMOTE_MCP_HOST = "api.githubcopilot.com";
const DEFAULT_DISCOVERY_TIMEOUT_MS = 5_000;
const DEFAULT_CALL_TIMEOUT_MS = 15_000;
const MIN_TIMEOUT_MS = 500;
const MAX_DISCOVERY_TIMEOUT_MS = 60_000;
const MAX_CALL_TIMEOUT_MS = 120_000;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9_.-]+$/;

export type GithubTokenKind =
  | "fine_grained_pat"
  | "classic_pat"
  | "oauth_token"
  | "app_user_token"
  | "app_installation_token"
  | "unknown";

export interface ResolvedGithubRemoteCredential {
  token: string | null;
  source: "dedicated" | "github_token" | "gh_token" | "none";
  kind: GithubTokenKind | "none";
  error: string | null;
}

export interface GithubRemoteMcpConfig {
  enabled: boolean;
  endpointUrl: string;
  headers: Record<string, string>;
  policy: RemoteMcpPolicy;
  credential: ResolvedGithubRemoteCredential;
  discoveryTimeoutMs: number;
  callTimeoutMs: number;
  configError: string | null;
  authHint: string;
}

export interface CreateGithubRemoteMcpProxyOptions {
  reservedNames: ReadonlySet<string>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (message: string) => void;
  discoveryCacheTtlMs?: number;
  maxDiscoveryPages?: number;
  maxResponseBytes?: number;
}

export function classifyGithubToken(token: string): GithubTokenKind {
  if (token.startsWith("github_pat_")) return "fine_grained_pat";
  if (token.startsWith("ghp_")) return "classic_pat";
  if (token.startsWith("gho_")) return "oauth_token";
  if (token.startsWith("ghu_")) return "app_user_token";
  if (token.startsWith("ghs_")) return "app_installation_token";
  return "unknown";
}

export function isGithubRemoteMcpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseTruthyFlag(env.GITHUB_REMOTE_MCP_ENABLED);
}

/**
 * Validate that the configured remote MCP endpoint is the trusted official
 * GitHub remote MCP endpoint (`https://api.githubcopilot.com/mcp` or `/mcp/...`).
 */
export function validateTrustedGithubRemoteMcpUrl(rawUrl: string | undefined): {
  url: string;
  forcesReadOnly: boolean;
  error: string | null;
} {
  const candidate = (rawUrl ?? "").trim();
  if (!candidate) {
    return { url: OFFICIAL_GITHUB_REMOTE_MCP_URL, forcesReadOnly: false, error: null };
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return {
      url: OFFICIAL_GITHUB_REMOTE_MCP_URL,
      forcesReadOnly: true,
      error: `GITHUB_REMOTE_MCP_URL is not a valid URL; only the trusted official endpoint ${OFFICIAL_GITHUB_REMOTE_MCP_URL} is permitted`,
    };
  }
  if (parsed.protocol !== "https:") {
    return {
      url: OFFICIAL_GITHUB_REMOTE_MCP_URL,
      forcesReadOnly: true,
      error: `GITHUB_REMOTE_MCP_URL must use https:// and point to the trusted official endpoint ${OFFICIAL_GITHUB_REMOTE_MCP_URL}`,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      url: OFFICIAL_GITHUB_REMOTE_MCP_URL,
      forcesReadOnly: true,
      error: "GITHUB_REMOTE_MCP_URL must not embed credentials in the URL",
    };
  }
  if (parsed.hostname.toLowerCase() !== TRUSTED_REMOTE_MCP_HOST || (parsed.port !== "" && parsed.port !== "443")) {
    return {
      url: OFFICIAL_GITHUB_REMOTE_MCP_URL,
      forcesReadOnly: true,
      error: `GITHUB_REMOTE_MCP_URL host is not trusted; credentials are only sent to https://${TRUSTED_REMOTE_MCP_HOST}/mcp/`,
    };
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    return {
      url: OFFICIAL_GITHUB_REMOTE_MCP_URL,
      forcesReadOnly: true,
      error: "GITHUB_REMOTE_MCP_URL must not include query parameters or fragments",
    };
  }
  if (!/^\/mcp(?:\/[A-Za-z0-9_-]+)*\/?$/.test(parsed.pathname)) {
    return {
      url: OFFICIAL_GITHUB_REMOTE_MCP_URL,
      forcesReadOnly: true,
      error: `GITHUB_REMOTE_MCP_URL path must be /mcp or a clean subpath under /mcp/ on ${TRUSTED_REMOTE_MCP_HOST}`,
    };
  }
  const segments = parsed.pathname.split("/").filter(Boolean);
  const forcesReadOnly = segments.includes("readonly");
  return { url: parsed.toString(), forcesReadOnly, error: null };
}

export function isDefaultGithubComApiUrl(rawApiUrl: string | undefined): boolean {
  const trimmed = (rawApiUrl ?? "").trim();
  if (!trimmed) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    const normalizedPath = parsed.pathname.replace(/\/+$/, "");
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.toLowerCase() === "api.github.com" &&
      (parsed.port === "" || parsed.port === "443") &&
      normalizedPath === "" &&
      parsed.search === "" &&
      parsed.hash === "" &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

export function resolveGithubRemoteCredential(env: NodeJS.ProcessEnv = process.env): ResolvedGithubRemoteCredential {
  const dedicated = env.GITHUB_REMOTE_MCP_TOKEN?.trim();
  if (dedicated) {
    if (hasControlChars(dedicated)) {
      return {
        token: null,
        source: "dedicated",
        kind: "unknown",
        error: "GITHUB_REMOTE_MCP_TOKEN contains invalid control characters",
      };
    }
    return {
      token: dedicated,
      source: "dedicated",
      kind: classifyGithubToken(dedicated),
      error: null,
    };
  }

  const githubToken = env.GITHUB_TOKEN?.trim();
  const ghToken = env.GH_TOKEN?.trim();
  const inherited = githubToken || ghToken || "";
  const source: ResolvedGithubRemoteCredential["source"] = githubToken ? "github_token" : ghToken ? "gh_token" : "none";

  if (!inherited) {
    return {
      token: null,
      source: "none",
      kind: "none",
      error:
        "GitHub official remote MCP requires authentication. Set GITHUB_REMOTE_MCP_TOKEN to a fine-grained PAT (recommended) or provide GITHUB_TOKEN/GH_TOKEN.",
    };
  }

  if (hasControlChars(inherited)) {
    return {
      token: null,
      source,
      kind: "unknown",
      error: "GitHub token contains invalid control characters",
    };
  }

  if (!isDefaultGithubComApiUrl(env.GITHUB_API_URL)) {
    return {
      token: null,
      source,
      kind: classifyGithubToken(inherited),
      error:
        "Refusing to send GITHUB_TOKEN/GH_TOKEN scoped to a custom GITHUB_API_URL to api.githubcopilot.com. Configure a dedicated GitHub.com PAT via GITHUB_REMOTE_MCP_TOKEN.",
    };
  }

  const kind = classifyGithubToken(inherited);
  if (kind === "app_installation_token") {
    return {
      token: null,
      source,
      kind,
      error:
        "Existing GITHUB_TOKEN/GH_TOKEN is a GitHub App installation or Actions token (ghs_*), which is not reused for GitHub's official remote MCP endpoint. Configure a dedicated fine-grained PAT via GITHUB_REMOTE_MCP_TOKEN.",
    };
  }

  return {
    token: inherited,
    source,
    kind,
    error: null,
  };
}

export function parseGithubRemoteMcpConfig(env: NodeJS.ProcessEnv = process.env): GithubRemoteMcpConfig {
  const enabled = isGithubRemoteMcpEnabled(env);
  const urlCheck = validateTrustedGithubRemoteMcpUrl(env.GITHUB_REMOTE_MCP_URL);
  const readOnly = parseReadOnlyFlag(env.GITHUB_REMOTE_MCP_READONLY) || urlCheck.forcesReadOnly;

  const toolsetsResult = parseIdentifierList("GITHUB_REMOTE_MCP_TOOLSETS", env.GITHUB_REMOTE_MCP_TOOLSETS);
  const toolsResult = parseIdentifierList("GITHUB_REMOTE_MCP_TOOLS", env.GITHUB_REMOTE_MCP_TOOLS);
  const excludeToolsResult = parseIdentifierList("GITHUB_REMOTE_MCP_EXCLUDE_TOOLS", env.GITHUB_REMOTE_MCP_EXCLUDE_TOOLS);

  const discoveryTimeoutMs = parseTimeoutMs(
    env.GITHUB_REMOTE_MCP_DISCOVERY_TIMEOUT_MS,
    DEFAULT_DISCOVERY_TIMEOUT_MS,
    MIN_TIMEOUT_MS,
    MAX_DISCOVERY_TIMEOUT_MS,
  );
  const callTimeoutMs = parseTimeoutMs(
    env.GITHUB_REMOTE_MCP_CALL_TIMEOUT_MS,
    DEFAULT_CALL_TIMEOUT_MS,
    MIN_TIMEOUT_MS,
    MAX_CALL_TIMEOUT_MS,
  );

  const headers: Record<string, string> = {};
  if (toolsetsResult.values.length > 0) {
    headers["x-mcp-toolsets"] = toolsetsResult.values.join(",");
  }
  if (toolsResult.values.length > 0) {
    headers["x-mcp-tools"] = toolsResult.values.join(",");
  }
  if (excludeToolsResult.values.length > 0) {
    headers["x-mcp-exclude-tools"] = excludeToolsResult.values.join(",");
  }
  if (readOnly) {
    headers["x-mcp-readonly"] = "true";
  }

  const toolsetsSet = toolsetsResult.values.length > 0 ? new Set(toolsetsResult.values) : undefined;
  const allowTools = toolsResult.values.length > 0 ? new Set(toolsResult.values) : undefined;
  const excludeTools = excludeToolsResult.values.length > 0 ? new Set(excludeToolsResult.values) : undefined;

  const allowToolPredicate =
    toolsetsSet && !toolsetsSet.has("all")
      ? (tool: RemoteToolDescriptor): boolean => {
          const toolset = asString(tool._meta?.toolset);
          return toolset === undefined ? true : toolsetsSet.has(toolset);
        }
      : undefined;

  const policy: RemoteMcpPolicy = {
    ...(allowTools ? { allowTools } : {}),
    ...(excludeTools ? { excludeTools } : {}),
    readOnly,
    // When only GITHUB_REMOTE_MCP_TOOLS is configured (without toolsets),
    // enforce it as a strict local allowlist even if upstream returns extra tools.
    allowDiscoveredOutsideAllowTools: toolsetsResult.values.length > 0 || toolsResult.values.length === 0,
    ...(allowToolPredicate ? { allowToolPredicate } : {}),
  };

  const credential = enabled
    ? resolveGithubRemoteCredential(env)
    : { token: null, source: "none" as const, kind: "none" as const, error: null };

  const configError =
    urlCheck.error ??
    toolsetsResult.error ??
    toolsResult.error ??
    excludeToolsResult.error ??
    credential.error ??
    null;

  const authHint =
    credential.source === "dedicated"
      ? "Verify that GITHUB_REMOTE_MCP_TOKEN is a valid GitHub PAT permitted by your organization's MCP/PAT policies and has the required repository read scopes."
      : "The reused GITHUB_TOKEN/GH_TOKEN may not be accepted by GitHub's official remote MCP endpoint or may lack required scopes/policies. Configure a dedicated fine-grained PAT via GITHUB_REMOTE_MCP_TOKEN.";

  return {
    enabled,
    endpointUrl: urlCheck.url,
    headers,
    policy,
    credential,
    discoveryTimeoutMs,
    callTimeoutMs,
    configError,
    authHint,
  };
}

export function createGithubRemoteMcpProxy(
  env: NodeJS.ProcessEnv = process.env,
  options: CreateGithubRemoteMcpProxyOptions,
): RemoteMcpProxy | null {
  const config = parseGithubRemoteMcpConfig(env);
  if (!config.enabled) {
    return null;
  }
  return createRemoteMcpProxy({
    providerName: "GitHub remote MCP",
    endpointUrl: config.endpointUrl,
    headers: config.headers,
    bearerToken: config.credential.token,
    configError: config.configError,
    policy: config.policy,
    reservedNames: options.reservedNames,
    clientInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    authGuidance: { hint: config.authHint },
    discoveryTimeoutMs: config.discoveryTimeoutMs,
    callTimeoutMs: config.callTimeoutMs,
    discoveryCacheTtlMs: options.discoveryCacheTtlMs,
    maxDiscoveryPages: options.maxDiscoveryPages,
    maxResponseBytes: options.maxResponseBytes,
    fetchImpl: options.fetchImpl,
    now: options.now,
    log: options.log,
  });
}

function parseTruthyFlag(raw: string | undefined): boolean {
  if (!raw) {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on";
}

/** Fail-closed read-only flag: defaults to `true` unless explicitly disabled. */
function parseReadOnlyFlag(raw: string | undefined): boolean {
  if (raw === undefined || raw.trim() === "") {
    return true;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "false" || normalized === "0" || normalized === "no" || normalized === "off") {
    return false;
  }
  return true;
}

function parseIdentifierList(envName: string, raw: string | undefined): { values: string[]; error: string | null } {
  if (!raw || !raw.trim()) {
    return { values: [], error: null };
  }
  const seen = new Set<string>();
  const values: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    if (!IDENTIFIER_PATTERN.test(trimmed)) {
      return {
        values: [],
        error: `${envName} contains an invalid identifier; only ASCII letters, digits, '_', '.', and '-' are allowed`,
      };
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      values.push(trimmed);
    }
  }
  return { values, error: null };
}

function parseTimeoutMs(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw || !raw.trim()) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return fallback;
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}
