import { asRecord } from "./shared";

type BusinessKeys = { entityKey?: string; operationKey?: string };
const MAX_KEY_BYTES = 512;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** GitHub Enterprise Server shares its web host with the REST API. */
export function githubWebInstance(apiUrl: string): string | undefined {
  if (CONTROL.test(apiUrl)) return undefined;
  try {
    const url = new URL(apiUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      return undefined;
    }
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    const webHost = host === "api.github.com" ? "github.com"
      : /^api\.[a-z0-9-]+\.ghe\.com$/.test(host) ? host.slice(4)
      : url.pathname.replace(/\/+$/, "") === "/api/v3" ? host
      : undefined;
    return webHost ? `${webHost}${url.port ? `:${url.port}` : ""}` : undefined;
  } catch {
    return undefined;
  }
}

// JSON numbers outside the safe integer range may already have been rounded.
// Decimal strings, when available, let us preserve the upstream ID exactly.
function decimalId(value: unknown): string | undefined {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined;
  if (typeof value !== "string" || !/^[0-9]+$/.test(value)) return undefined;
  return value.replace(/^0+/, "") || undefined;
}

function encodeSegment(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function makeKeys(
  instance: string | undefined, repoId: unknown, kind: "pr" | "review_comment" | "workflow_run", id: unknown,
  operation?: { action: string; revision: unknown },
): BusinessKeys {
  const scope = decimalId(repoId);
  const entity = decimalId(id);
  if (!instance || CONTROL.test(instance) || !scope || !entity) return {};
  const entityKey = ["v1", "github", instance, scope, kind, entity].map(encodeSegment).join(":");
  // The encoded keys contain only ASCII, so length is their byte length.
  if (entityKey.length > MAX_KEY_BYTES) return {};
  const revision = decimalId(operation?.revision);
  if (!operation || !revision) return { entityKey };
  const operationKey = `${entityKey}:${encodeSegment(operation.action)}:${revision}`;
  return operationKey.length <= MAX_KEY_BYTES ? { entityKey, operationKey } : { entityKey };
}

export function pullBaseRepoId(pull: Record<string, unknown>): unknown {
  // A fork can have its own repository ID. The PR is owned by the base.
  return asRecord(asRecord(pull.base).repo).id;
}

export function pullBusinessKeys(instance: string | undefined, repoId: unknown, number: unknown, opened = false): BusinessKeys {
  return makeKeys(instance, repoId, "pr", number, opened ? { action: "opened", revision: 1 } : undefined);
}

export function reviewCommentBusinessKeys(instance: string | undefined, repoId: unknown, id: unknown, created: boolean): BusinessKeys {
  return makeKeys(instance, repoId, "review_comment", id, created ? { action: "created", revision: 1 } : undefined);
}

/** For individual workflow-run events, never for a PR's aggregate check result. */
export function workflowRunBusinessKeys(instance: string | undefined, repoId: unknown, run: Record<string, unknown>): BusinessKeys {
  return makeKeys(instance, repoId, "workflow_run", run.id, run.status === "completed"
    ? { action: "completed", revision: run.run_attempt } : undefined);
}
