/**
 * GitHub-specific configuration, trust boundary, and credential resolution
 * for the built-in official Remote GitHub MCP Server proxy.
 *
 * Generic Streamable HTTP MCP discovery, pagination, policy filtering,
 * timeouts, and non-replay call forwarding live in `./remote_mcp_proxy`.
 *
 * Security & trust boundaries:
 * - Built-in official endpoint only (`https://api.githubcopilot.com/mcp/`, HTTPS, no redirects).
 * - On-demand discovery/call only: starting the server, polling events, or calling native
 *   tools never sends tokens to `api.githubcopilot.com`.
 * - Never sends a custom `GITHUB_API_URL` (GHES) token to `api.githubcopilot.com`.
 * - Never implicitly sends incompatible GitHub App installation / Actions tokens (`ghs_*`)
 *   inherited from `GITHUB_TOKEN`/`GH_TOKEN`; instructs the operator to configure
 *   `GITHUB_REMOTE_MCP_TOKEN` instead.
 * - `GITHUB_REMOTE_MCP_READONLY` defaults to `true` and applies ONLY to proxied remote
 *   MCP tools; native `plugins/github-mcp` tools are unaffected and remain controlled by
 *   host-level tool grants.
 * - Legacy restricting env vars (`GITHUB_REMOTE_MCP_ENABLED` set to a non-truthy value, or
 *   `GITHUB_REMOTE_MCP_URL` set to a subpath or untrusted URL) fail closed with actionable
 *   migration diagnostics instead of silently widening access.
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
  endpointUrl: string;
  headers: Record<string, string>;
  policy: RemoteMcpPolicy;
  credential: ResolvedGithubRemoteCredential;
  discoveryTimeoutMs: number;
  callTimeoutMs: number;
  configError: string | null;
  warnings: string[];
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

function checkLegacyEnabled(raw: string | undefined): { error: string | null; warning: string | null } {
  if (raw === undefined) {
    return { error: null, warning: null };
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on") {
    return {
      error: null,
      warning:
        "GITHUB_REMOTE_MCP_ENABLED has been removed and is no longer required; remove it from the connector environment.",
    };
  }
  return {
    error:
      "GITHUB_REMOTE_MCP_ENABLED has been removed and is no longer a permission control; tighten host tool grants or credentials before removing GITHUB_REMOTE_MCP_ENABLED.",
    warning: null,
  };
}

function checkLegacyUrl(raw: string | undefined): { error: string | null; warning: string | null } {
  if (raw === undefined) {
    return { error: null, warning: null };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      error: null,
      warning: `GITHUB_REMOTE_MCP_URL has been removed because ${OFFICIAL_GITHUB_REMOTE_MCP_URL} is now built in; remove GITHUB_REMOTE_MCP_URL.`,
    };
  }
  try {
    const parsed = new URL(trimmed);
    const isOfficialHost =
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      parsed.hostname.toLowerCase() === TRUSTED_REMOTE_MCP_HOST &&
      (parsed.port === "" || parsed.port === "443") &&
      parsed.search === "" &&
      parsed.hash === "";
    if (isOfficialHost && (parsed.pathname === "/mcp" || parsed.pathname === "/mcp/")) {
      return {
        error: null,
        warning: `GITHUB_REMOTE_MCP_URL has been removed because ${OFFICIAL_GITHUB_REMOTE_MCP_URL} is now built in; remove GITHUB_REMOTE_MCP_URL.`,
      };
    }
    if (isOfficialHost && /^\/mcp\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\/?$/.test(parsed.pathname)) {
      return {
        error:
          `GITHUB_REMOTE_MCP_URL has been removed and ${OFFICIAL_GITHUB_REMOTE_MCP_URL} is now built in. ` +
          "Migrate URL subpath restrictions to GITHUB_REMOTE_MCP_TOOLSETS, GITHUB_REMOTE_MCP_TOOLS, " +
          "GITHUB_REMOTE_MCP_EXCLUDE_TOOLS, or GITHUB_REMOTE_MCP_READONLY, then remove GITHUB_REMOTE_MCP_URL.",
        warning: null,
      };
    }
  } catch {
    // Fall through to sanitized invalid-URL migration error without echoing raw value.
  }
  return {
    error:
      `GITHUB_REMOTE_MCP_URL has been removed; only the built-in official endpoint ${OFFICIAL_GITHUB_REMOTE_MCP_URL} is supported. ` +
      "Remove GITHUB_REMOTE_MCP_URL after verifying your connector configuration.",
    warning: null,
  };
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
  const legacyEnabled = checkLegacyEnabled(env.GITHUB_REMOTE_MCP_ENABLED);
  const legacyUrl = checkLegacyUrl(env.GITHUB_REMOTE_MCP_URL);
  const readOnly = parseReadOnlyFlag(env.GITHUB_REMOTE_MCP_READONLY);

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

  const credential = resolveGithubRemoteCredential(env);

  const warnings: string[] = [];
  if (legacyEnabled.warning) warnings.push(legacyEnabled.warning);
  if (legacyUrl.warning) warnings.push(legacyUrl.warning);

  const configError =
    legacyEnabled.error ??
    legacyUrl.error ??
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
    endpointUrl: OFFICIAL_GITHUB_REMOTE_MCP_URL,
    headers,
    policy,
    credential,
    discoveryTimeoutMs,
    callTimeoutMs,
    configError,
    warnings,
    authHint,
  };
}

export function createGithubRemoteMcpProxy(
  env: NodeJS.ProcessEnv = process.env,
  options: CreateGithubRemoteMcpProxyOptions,
): RemoteMcpProxy {
  const config = parseGithubRemoteMcpConfig(env);
  const proxy = createRemoteMcpProxy({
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
  if (config.warnings.length === 0) {
    return proxy;
  }
  let loggedWarnings = false;
  const emitWarningsOnce = (): void => {
    if (loggedWarnings) return;
    loggedWarnings = true;
    for (const warning of config.warnings) {
      options.log?.(warning);
    }
  };
  return {
    listTools: () => {
      emitWarningsOnce();
      return proxy.listTools();
    },
    callTool: (name, args) => {
      emitWarningsOnce();
      return proxy.callTool(name, args);
    },
    resetCache: () => proxy.resetCache(),
  };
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
