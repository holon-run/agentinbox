import { JsonRpcError, PluginRpcError } from "./contract";
import { digest, intOption, secureBaseUrl } from "./shared";

export const TOPIC_PATTERN = /^[-_A-Za-z0-9]{1,64}$/u;
export const PUBLISH_TOOL = "publish_message";
const MAX_TOPICS = 10;

export interface PublishPolicy {
  tools: string[];
  topics: string[];
  maxMessageBytes: number;
}

export interface Config {
  /** Normalized server base URL; may include a reverse-proxy path prefix. */
  base: URL;
  /** Stable host-defined instance identifier; changing it invalidates cursors. */
  instanceId: string;
  /** Host-configured topic allowlist. */
  topics: string[];
  token?: string;
  publish?: PublishPolicy;
  /** Non-blocking sanitized diagnostics (e.g. plaintext HTTP risk notice or retired switch reminder). */
  warnings?: string[];
}

/** Cursor scope: one instance and one topic, independent of filters. */
export function scopeFor(config: Config, topic: string): string {
  return digest(JSON.stringify([config.instanceId, topic]));
}

export function topicList(raw: string | undefined): string[] {
  const topics = [...new Set((raw ?? "").split(",").map((topic) => topic.trim()).filter(Boolean))];
  if (!topics.length || topics.length > MAX_TOPICS || topics.some((topic) => !TOPIC_PATTERN.test(topic))) {
    throw new PluginRpcError(
      JsonRpcError.InvalidParams,
      `NTFY_TOPICS must list 1-${MAX_TOPICS} ntfy topic names ([A-Za-z0-9_-], max 64 each).`,
    );
  }
  return topics;
}

function publishPolicy(raw: string | undefined, topics: string[]): PublishPolicy | undefined {
  if (!raw) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "NTFY_PUBLISH_POLICY must be a JSON object.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "NTFY_PUBLISH_POLICY must be a JSON object.");
  }
  const policy = value as Record<string, unknown>;
  if (Object.keys(policy).some((key) => !["tools", "topics", "maxMessageBytes"].includes(key))) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "NTFY_PUBLISH_POLICY has an unsupported field.");
  }
  const tools = policy.tools;
  if (!Array.isArray(tools) || !tools.length || tools.some((tool) => tool !== PUBLISH_TOOL)) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, `NTFY_PUBLISH_POLICY.tools may only grant "${PUBLISH_TOOL}".`);
  }
  const granted = policy.topics;
  if (!Array.isArray(granted) || !granted.length || granted.some((topic) => typeof topic !== "string" || !topics.includes(topic))) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "NTFY_PUBLISH_POLICY.topics must be a non-empty subset of NTFY_TOPICS.");
  }
  return {
    tools: [PUBLISH_TOOL],
    topics: [...new Set(granted as string[])],
    maxMessageBytes: intOption(policy.maxMessageBytes, 4096, 1, 65536, "NTFY_PUBLISH_POLICY.maxMessageBytes"),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const rawBase = env.NTFY_BASE_URL;
  if (!rawBase) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "Configure NTFY_BASE_URL and NTFY_TOPICS on the host.");
  }
  const base = secureBaseUrl(rawBase);
  const warnings: string[] = [];
  if (env.NTFY_ALLOW_INSECURE_HTTP !== undefined) {
    if (env.NTFY_ALLOW_INSECURE_HTTP !== "true" && base.protocol === "http:") {
      throw new PluginRpcError(
        JsonRpcError.InvalidParams,
        "NTFY_ALLOW_INSECURE_HTTP has been removed and no longer blocks plain HTTP URLs; " +
          "switch NTFY_BASE_URL to https:// or remove NTFY_ALLOW_INSECURE_HTTP to accept plaintext HTTP.",
      );
    }
    warnings.push(
      "NTFY_ALLOW_INSECURE_HTTP has been removed and is no longer required; remove it from the connector environment.",
    );
  }
  if (base.protocol === "http:") {
    warnings.push(
      "warning: NTFY_BASE_URL uses plaintext http://; notifications and bearer tokens (if configured) are sent unencrypted over the network. Prefer https:// when available.",
    );
  }
  const topics = topicList(env.NTFY_TOPICS);
  const token = env.NTFY_ACCESS_TOKEN;
  if (token !== undefined && (!token || token.length > 4096 || /[\s\p{Cc}]/u.test(token))) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "NTFY_ACCESS_TOKEN must be a non-empty token without whitespace.");
  }
  const instanceId = env.NTFY_INSTANCE_ID?.trim() || `${base.origin}${base.pathname}`;
  if (!/^[A-Za-z0-9._:/@-]{1,256}$/u.test(instanceId)) {
    throw new PluginRpcError(JsonRpcError.InvalidParams, "NTFY_INSTANCE_ID contains unsupported characters.");
  }
  const publish = publishPolicy(env.NTFY_PUBLISH_POLICY, topics);
  return {
    base,
    instanceId,
    topics,
    ...(token ? { token } : {}),
    ...(publish === undefined ? {} : { publish }),
    ...(warnings.length ? { warnings } : {}),
  };
}
