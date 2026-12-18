import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";

export const SMOKE_INSTALL_REGISTRY = "https://registry.npmjs.org";
export const SMOKE_INSTALL_ATTEMPTS = 3;
export const SMOKE_INSTALL_TIMEOUT_MS = 120_000;
const RETRY_BACKOFF_MS = [1_000, 3_000];
const TRANSIENT_NPM_CODES = ["ETIMEDOUT", "ECONNRESET", "EAI_AGAIN"];
// A freshly published version can appear in the registry packument before its
// tarball is downloadable; npm reports that window as an E404 for the tarball.
const REGISTRY_TARBALL_404 =
  /npm (?:error|ERR!) 404 Not Found - GET https:\/\/registry\.npmjs\.org\/\S+\.tgz\b/;

// stderr is piped for retry classification; give npm verbose output generous
// headroom so spawnSync does not die with ENOBUFS and lose the real error.
const SMOKE_INSTALL_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

/**
 * True when npm failed because of a transient registry/CDN condition that a
 * clean reinstall may fix. Everything else (dependency resolution, permissions,
 * policy) must fail immediately without retrying.
 */
export function isTransientNpmInstallFailure(stderr) {
  const text = typeof stderr === "string" ? stderr : "";
  if (REGISTRY_TARBALL_404.test(text)) return true;
  return TRANSIENT_NPM_CODES.some((code) =>
    new RegExp(`npm (?:error|ERR!) code ${code}\\b`).test(text));
}

/** Compact last-error summary for an assertion message. */
export function summarizeNpmInstallFailure(stderr, limit = 600) {
  const lines = String(stderr ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const errorLines = lines.filter((line) => /^npm (?:error|ERR!)/.test(line));
  const summary = (errorLines.length > 0 ? errorLines : lines).slice(-6).join(" | ");
  const text = summary || "no npm stderr output";
  return text.length > limit ? text.slice(text.length - limit) : text;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Install the packed plugin tarball into an isolated smoke directory, retrying
 * only transient registry failures. Each attempt's npm stderr is replayed so
 * CI logs stay as visible as before.
 */
export function installSmokeTarball({
  tarball,
  cwd,
  env,
  attempts = SMOKE_INSTALL_ATTEMPTS,
  timeoutMs = SMOKE_INSTALL_TIMEOUT_MS,
  spawn = spawnSync,
  sleep = sleepSync,
  stderr: errOut = process.stderr,
}) {
  let lastStderr = "";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    // A failed install may leave a partial node_modules or lockfile that would
    // poison the next attempt; always reinstall from a clean slate.
    rmSync(join(cwd, "node_modules"), { force: true, recursive: true });
    rmSync(join(cwd, "package-lock.json"), { force: true });
    const result = spawn("npm", [
      "install", "--engine-strict", "--omit=dev", "--no-audit", "--no-fund",
      `--registry=${SMOKE_INSTALL_REGISTRY}`, tarball,
    ], {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "inherit", "pipe"],
      timeout: timeoutMs,
      maxBuffer: SMOKE_INSTALL_MAX_BUFFER_BYTES,
    });
    lastStderr = result.stderr ?? "";
    if (lastStderr) errOut.write(lastStderr);
    if (result.error) throw result.error;
    if (result.status === 0) return attempt;
    if (!isTransientNpmInstallFailure(lastStderr) || attempt === attempts) {
      throw new Error(`npm install failed for ${tarball} after ${attempt} attempt(s): `
        + summarizeNpmInstallFailure(lastStderr));
    }
    const backoff = RETRY_BACKOFF_MS[Math.min(attempt - 1, RETRY_BACKOFF_MS.length - 1)];
    errOut.write(`npm install attempt ${attempt}/${attempts} hit a transient registry error; `
      + `retrying in ${backoff}ms\n`);
    sleep(backoff);
  }
  // Unreachable: the loop always returns or throws.
  throw new Error(`npm install failed for ${tarball} after ${attempts} attempt(s)`);
}
