/** Small shared coercion helpers, kept dependency-free and total. */

import { createHash } from "node:crypto";

/**
 * Stable digest of the subscription-scoping parts of parsed poll arguments.
 * `pollIntervalSecs` is excluded: it is host-side scheduling tuning and must
 * not invalidate an otherwise compatible cursor. Every event plane embeds
 * this digest in its cursor and rejects a cursor scoped to different
 * arguments, so a cursor from one subscription can never be consumed with
 * another subscription's arguments.
 */
export function argumentScopeDigest(args: Record<string, unknown>): string {
  const { pollIntervalSecs: _pollIntervalSecs, ...scopeArgs } = args;
  const canonical = Object.keys(scopeArgs).sort()
    .map((key) => [key, scopeArgs[key]])
    .filter(([, value]) => value !== undefined);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items = value.filter((item): item is string => typeof item === "string" && item.length > 0);
  return items.length > 0 ? items : undefined;
}

export function asNumberArray(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items = value.filter(
    (item): item is number => typeof item === "number" && Number.isSafeInteger(item) && item > 0,
  );
  return items.length > 0 ? items : undefined;
}

export function shortSha(sha: string | undefined | null): string {
  return typeof sha === "string" && sha.length >= 7 ? sha.slice(0, 7) : "unknown";
}

export function truncateText(value: string | null | undefined, maxLength = 200): string | null {
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 1)}…` : normalized;
}

/** Parse `owner/name`; throws invalid-params style Error on malformed input. */
export function parseRepoRef(repo: string): { owner: string; name: string } {
  const parts = repo.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0].includes(" ") || parts[1].includes(" ")) {
    throw new Error(`repo must be in owner/name form`);
  }
  return { owner: parts[0], name: parts[1] };
}
