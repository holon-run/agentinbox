export class RequestFailure extends Error {
  constructor(readonly outcome: "rejected" | "unknown") {
    super(`Gitea request: ${outcome}`);
  }
}

export function gitea(env: NodeJS.ProcessEnv, request = fetch) {
  const url = new URL(env.GITEA_URL ?? "");
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
    !(url.protocol === "https:" || (loopback && url.protocol === "http:"))) {
    throw new Error("Expected HTTPS GITEA_URL");
  }
  const instance = url.href.replace(/\/+$/, "");
  async function send(path: string, body?: string, onHeaders?: (headers: Headers) => void): Promise<unknown> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (env.GITEA_TOKEN) headers.Authorization = `token ${env.GITEA_TOKEN}`;
    if (body !== undefined) {
      if (!env.GITEA_TOKEN || env.GITEA_ALLOW_COMMENTS !== "true") throw new RequestFailure("rejected");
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
