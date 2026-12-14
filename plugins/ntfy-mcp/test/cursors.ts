import { assert } from "./helpers";
import { digest } from "../src/shared";

export function scope(topic = "alerts", instanceId = "test-instance"): string {
  return digest(JSON.stringify([instanceId, topic]));
}

export function encode(scopeValue: string): string {
  return Buffer.from(
    JSON.stringify({ v: 1, scope: scopeValue, anchor: { id: "aa", time: 100 }, seen: [] }),
    "utf8",
  ).toString("base64url");
}

export function encodeState(
  scopeValue: string,
  anchor: { id: string | null; time: number },
  seen: Array<[string, number]> = [],
  gap?: string,
): string {
  return Buffer.from(
    JSON.stringify({ v: 1, scope: scopeValue, anchor, seen, ...(gap !== undefined ? { gap } : {}) }),
    "utf8",
  ).toString("base64url");
}

export interface DecodedCursor {
  v: number;
  scope: string;
  anchor: { id: string | null; time: number };
  seen: Array<[string, number]>;
  gap?: string;
}

export function decode(cursor: string | null | undefined): DecodedCursor {
  assert.ok(typeof cursor === "string" && cursor.length > 0);
  return JSON.parse(Buffer.from(cursor as string, "base64url").toString("utf8")) as DecodedCursor;
}
