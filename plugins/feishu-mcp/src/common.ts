export type RecordValue = Record<string, unknown>;

export function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}

export function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export class InvalidParams extends Error {}
export class FeishuError extends Error {}

export function onlyKeys(input: RecordValue, allowed: readonly string[]): void {
  if (Object.keys(input).some((key) => !allowed.includes(key))) {
    throw new InvalidParams("Unexpected argument.");
  }
}

export function stringArg(input: RecordValue, key: string, required = false): string | undefined {
  const value = input[key];
  if (value === undefined && !required) return undefined;
  const text = nonEmpty(value);
  if (!text) throw new InvalidParams(`${key} must be a non-empty string.`);
  return text;
}

export function intArg(value: unknown, key: string, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new InvalidParams(`${key} must be an integer from 1 to ${max}.`);
  }
  return value;
}
