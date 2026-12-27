export class RequestFailure extends Error {
  constructor(readonly outcome: "rejected" | "unknown", message = `Gitea request: ${outcome}`) {
    super(message);
  }
}

export function legacyCommentSwitch(env: NodeJS.ProcessEnv): {
  blocked: boolean;
  error: string | null;
  warning: string | null;
} {
  const raw = env.GITEA_ALLOW_COMMENTS;
  if (raw === undefined) {
    return { blocked: false, error: null, warning: null };
  }
  if (raw === "true") {
    return {
      blocked: false,
      error: null,
      warning: "GITEA_ALLOW_COMMENTS has been removed and is no longer required; remove it from the connector environment.",
    };
  }
  return {
    blocked: true,
    error:
      "Gitea comment rejected: GITEA_ALLOW_COMMENTS has been removed and is no longer a permission control; " +
      "tighten host tool grants or GITEA_TOKEN scopes, then remove GITEA_ALLOW_COMMENTS.",
    warning: null,
  };
}

export function gitea(env: NodeJS.ProcessEnv, request = fetch, log?: (message: string) => void) {
  const url = new URL(env.GITEA_URL ?? "");
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
    !(url.protocol === "https:" || (loopback && url.protocol === "http:"))) {
    throw new Error("Expected HTTPS GITEA_URL");
  }
  const instance = url.href.replace(/\/+$/, "");
  const legacy = legacyCommentSwitch(env);
  let loggedWarning = false;
  async function send(path: string, body?: string, onHeaders?: (headers: Headers) => void): Promise<unknown> {
    const token = env.GITEA_TOKEN?.trim();
    const headers: Record<string, string> = { Accept: "application/json" };
    if (token) headers.Authorization = `token ${token}`;
    if (body !== undefined) {
      if (legacy.blocked && legacy.error) {
        throw new RequestFailure("rejected", legacy.error);
      }
      if (legacy.warning && !loggedWarning) {
        loggedWarning = true;
        log?.(legacy.warning);
      }
      if (!token) {
        throw new RequestFailure("rejected", "Gitea comment rejected: GITEA_TOKEN is required.");
      }
      headers["Content-Type"] = "application/json";
    }
    try {
      const response = await request(`${instance}/api/v1${path}`, {
        headers, method: body === undefined ? "GET" : "POST", redirect: "error",
        body: body === undefined ? undefined : JSON.stringify({ body }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        throw new RequestFailure(response.status >= 400 && response.status < 500 && response.status !== 408
          ? "rejected" : "unknown");
      }
      onHeaders?.(response.headers);
      return await response.json();
    } catch (error) {
      if (error instanceof RequestFailure) throw error;
      throw new RequestFailure("unknown");
    }
  }
  return {
    instance,
    get: (path: string, onHeaders?: (headers: Headers) => void) => send(path, undefined, onHeaders),
    comment: (path: string, body: string) => send(path, body),
  };
}
