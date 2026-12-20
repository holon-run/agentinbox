import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

// Node may reparse these TypeScript tests as native ESM when no package-level
// module type is declared, in which case CommonJS's `__dirname` is unavailable.
// The release tests are always launched from the workspace root (and npm
// preserves that location in INIT_CWD), so use the invocation root instead.
const REPO_ROOT = resolve(process.env.INIT_CWD ?? process.cwd());
const INSTALL_MODULE = join(REPO_ROOT, "scripts", "mcp_plugin_install.mjs");

// TypeScript compiles `import()` under module: CommonJS into `require()`, which cannot load ESM `.mjs`
// cleanly across all Node versions; use dynamic import via Function to preserve native ESM import().
const dynamicImport = new Function("specifier", "return import(specifier);") as (
  specifier: string,
) => Promise<Record<string, any>>;

async function loadInstallModule() {
  return dynamicImport(pathToFileURL(INSTALL_MODULE).href);
}

const REGISTRY_404_STDERR = [
  "npm error code E404",
  "npm error 404 Not Found - GET https://registry.npmjs.org/ws/-/ws-8.23.4.tgz - Not found",
  "npm error 404",
  "",
].join("\n");

function captureStderr() {
  const chunks: string[] = [];
  return {
    chunks,
    stream: {
      write(chunk: string) {
        chunks.push(String(chunk));
        return true;
      },
    },
  };
}

/** Temp smoke dir with a fake `npm` executable injected through PATH. */
function setupStubNpm(script: (paths: { countFile: string; attemptsLog: string }) => string) {
  const root = mkdtempSync(join(tmpdir(), "agentinbox-smoke-stub-"));
  const binDir = join(root, "bin");
  const cwd = join(root, "cwd");
  mkdirSync(binDir);
  mkdirSync(cwd);
  const countFile = join(root, "count");
  const attemptsLog = join(root, "attempts.log");
  const npmPath = join(binDir, "npm");
  writeFileSync(npmPath, script({ countFile, attemptsLog }), "utf8");
  chmodSync(npmPath, 0o755);
  return {
    root,
    cwd,
    countFile,
    attemptsLog,
    env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: cwd },
    cleanup() {
      rmSync(root, { force: true, recursive: true });
    },
  };
}

function attemptCount(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8").trim() : "0";
}

test("transient install failures are limited to registry tarball 404s and network codes", async () => {
  const { isTransientNpmInstallFailure } = await loadInstallModule();

  assert.equal(isTransientNpmInstallFailure(REGISTRY_404_STDERR), true);
  assert.equal(isTransientNpmInstallFailure("npm error code ETIMEDOUT\n"), true);
  assert.equal(isTransientNpmInstallFailure("npm ERR! code ECONNRESET\n"), true);
  assert.equal(isTransientNpmInstallFailure("npm error code EAI_AGAIN\n"), true);

  assert.equal(isTransientNpmInstallFailure(""), false);
  assert.equal(isTransientNpmInstallFailure("npm error code EACCES\n"), false);
  assert.equal(isTransientNpmInstallFailure("npm error code ERESOLVE\n"), false);
  // A 404 from a non-registry URL or a non-tarball registry path must not trigger a retry.
  assert.equal(
    isTransientNpmInstallFailure(
      "npm error code E404\nnpm error 404 Not Found - GET http://127.0.0.1:4873/plugin.tgz\n",
    ),
    false,
  );
  assert.equal(
    isTransientNpmInstallFailure(
      "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/ws\n",
    ),
    false,
  );
});

test("smoke install retries a transient registry 404 and cleans state between attempts", async () => {
  const { installSmokeTarball } = await loadInstallModule();
  const stub = setupStubNpm(({ countFile, attemptsLog }) => `#!/bin/sh
set -eu
count=0
if [ -f "${countFile}" ]; then count=$(cat "${countFile}"); fi
count=$((count + 1))
echo "$count" > "${countFile}"
state=clean
if [ -d ./node_modules ] || [ -f ./package-lock.json ]; then state=dirty; fi
echo "$count $state" >> "${attemptsLog}"
if [ "$count" -eq 1 ]; then
  mkdir -p ./node_modules/stale
  echo partial > ./node_modules/stale/file.txt
  echo '{"lockfileVersion":3}' > ./package-lock.json
  cat >&2 <<'NPMERR'
npm error code E404
npm error 404 Not Found - GET https://registry.npmjs.org/ws/-/ws-8.23.4.tgz - Not found
npm error 404
NPMERR
  exit 1
fi
echo "added 1 package" >&2
exit 0
`);
  const capture = captureStderr();
  try {
    const attempts = installSmokeTarball({
      tarball: "/tmp/plugin.tgz",
      cwd: stub.cwd,
      env: stub.env,
      sleep: () => {},
      stderr: capture.stream,
    });
    assert.equal(attempts, 2);
    assert.equal(attemptCount(stub.countFile), "2");
    assert.deepEqual(readFileSync(stub.attemptsLog, "utf8").trim().split("\n"), ["1 clean", "2 clean"]);
    // Every npm stderr line is replayed, plus one retry notice.
    const log = capture.chunks.join("");
    assert.match(log, /npm error 404 Not Found - GET https:\/\/registry\.npmjs\.org\/ws\/-\/ws-8\.23\.4\.tgz/);
    assert.match(log, /npm install attempt 1\/3 hit a transient registry error/);
    assert.match(log, /added 1 package/);
    assert.equal(existsSync(join(stub.cwd, "node_modules", "stale")), false);
    assert.equal(existsSync(join(stub.cwd, "package-lock.json")), false);
  } finally {
    stub.cleanup();
  }
});

test("smoke install fails immediately on non-transient npm errors", async () => {
  const { installSmokeTarball } = await loadInstallModule();
  const stub = setupStubNpm(({ countFile }) => `#!/bin/sh
set -eu
count=0
if [ -f "${countFile}" ]; then count=$(cat "${countFile}"); fi
count=$((count + 1))
echo "$count" > "${countFile}"
echo "npm error code EACCES" >&2
echo "npm error permission denied for the smoke cache" >&2
exit 1
`);
  const capture = captureStderr();
  try {
    assert.throws(
      () => installSmokeTarball({
        tarball: "/tmp/plugin.tgz",
        cwd: stub.cwd,
        env: stub.env,
        sleep: () => {},
        stderr: capture.stream,
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /after 1 attempt\(s\)/);
        assert.match(error.message, /EACCES/);
        return true;
      },
    );
    assert.equal(attemptCount(stub.countFile), "1");
    assert.equal(capture.chunks.join("").includes("retrying"), false);
  } finally {
    stub.cleanup();
  }
});

test("smoke install reports attempts and last npm error after exhausting retries", async () => {
  const { installSmokeTarball } = await loadInstallModule();
  const stub = setupStubNpm(({ countFile }) => `#!/bin/sh
set -eu
count=0
if [ -f "${countFile}" ]; then count=$(cat "${countFile}"); fi
count=$((count + 1))
echo "$count" > "${countFile}"
cat >&2 <<'NPMERR'
npm error code E404
npm error 404 Not Found - GET https://registry.npmjs.org/ws/-/ws-8.23.4.tgz - Not found
npm error 404
NPMERR
exit 1
`);
  const capture = captureStderr();
  try {
    assert.throws(
      () => installSmokeTarball({
        tarball: "/tmp/plugin.tgz",
        cwd: stub.cwd,
        env: stub.env,
        sleep: () => {},
        stderr: capture.stream,
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /after 3 attempt\(s\)/);
        assert.match(error.message, /ws-8\.23\.4\.tgz/);
        return true;
      },
    );
    assert.equal(attemptCount(stub.countFile), "3");
    const log = capture.chunks.join("");
    assert.equal(log.split("404 Not Found").length - 1, 3);
    assert.equal(log.split("retrying in").length - 1, 2);
  } finally {
    stub.cleanup();
  }
});
