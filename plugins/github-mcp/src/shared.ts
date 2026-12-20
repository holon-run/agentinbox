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

/**
 * Normalize an upstream timestamp to canonical UTC second resolution
 * (`YYYY-MM-DDTHH:MM:SSZ`) so equivalent upstream instants serialize
 * identically regardless of millisecond suffix formatting.
 */
export function canonicalIsoSecond(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    return undefined;
  }
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
}

/** Return the newest valid timestamp among inputs in canonical UTC second format. */
export function maxIsoTimestamp(...values: Array<string | undefined>): string | undefined {
  let maxMs: number | undefined;
  for (const value of values) {
    if (!value) {
      continue;
    }
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) {
      continue;
    }
    const floored = Math.floor(ms / 1000) * 1000;
    if (maxMs === undefined || floored > maxMs) {
      maxMs = floored;
    }
  }
  return maxMs === undefined ? undefined : new Date(maxMs).toISOString().replace(".000Z", "Z");
}

export function sortedUniqueNumbers(values: Iterable<number>): number[] {
  return Array.from(new Set(values)).sort((left, right) => left - right);
}

export function sortedUniqueStrings(values: Iterable<string>): string[] {
  return Array.from(new Set(values)).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}
