import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

// The release tests are launched from the workspace root (npm preserves that
// location in INIT_CWD); use the invocation root as anchor.
const REPO_ROOT = resolve(process.env.INIT_CWD ?? process.cwd());
const SCRIPT = join(REPO_ROOT, "scripts", "first_publish_mcp_plugin.sh");
const PLUGIN = "github";
const PACKAGE_NAME = "@holon-run/agentinbox-plugin-github";
const TARGET_VERSION = JSON.parse(
  readFileSync(join(REPO_ROOT, "plugins", "github-mcp", "package.json"), "utf8"),
).version as string;

type RegistryCase = {
  /** HTTP status emitted by the stub curl. */
  status: string;
  /** Body written to the curl --output file. Defaults to a 404-style error body. */
  body?: string;
  /** If set, the stub curl exits non-zero after writing the output. */
  failCurl?: boolean;
};

type StubResult = {
  status: number;
  stdout: string;
  stderr: string;
  npmCalls: string[];
  curlCalls: string[];
};

function runScript(registry: RegistryCase, opts: { registryOnly: boolean; extraArgs?: string[] }): StubResult {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "agentinbox-first-publish-"));
  const binDir = join(root, "bin");
  const curlLog = join(root, "curl.log");
  const npmLog = join(root, "npm.log");
  mkdirSync(binDir);

  const curlStub = `#!/usr/bin/env bash
set -euo pipefail
out=""
prev=""
for arg in "$@"; do
  if [[ "$prev" == "--output" ]]; then out="$arg"; fi
  prev="$arg"
done
printf '%s\\n' "$*" >> ${JSON.stringify(curlLog)}
body=$(cat <<'BODY'
${registry.body ?? ""}
BODY
)
if [[ -n "$out" ]]; then printf '%s' "$body" > "$out"; fi
printf '%s' ${JSON.stringify(registry.status)}
${registry.failCurl ? "exit 6" : "exit 0"}
`;
  writeFileSync(join(binDir, "curl"), curlStub, "utf8");
  chmodSync(join(binDir, "curl"), 0o755);

  const npmStub = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(npmLog)}
exit 0
`;
  writeFileSync(join(binDir, "npm"), npmStub, "utf8");
  chmodSync(join(binDir, "npm"), 0o755);

  // A clean-worktree stub keeps the test independent of the checkout state.
  const gitStub = `#!/usr/bin/env bash
case "$1" in
  status) exit 0 ;;
  rev-parse) printf 'abcdef0\\n'; exit 0 ;;
  *) exit 0 ;;
esac
`;
  writeFileSync(join(binDir, "git"), gitStub, "utf8");
  chmodSync(join(binDir, "git"), 0o755);

  try {
    const args = [SCRIPT, PLUGIN, ...(opts.extraArgs ?? [])];
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      FIRST_PUBLISH_CURL: join(binDir, "curl"),
      FIRST_PUBLISH_NPM: join(binDir, "npm"),
      FIRST_PUBLISH_GIT: join(binDir, "git"),
      FIRST_PUBLISH_REGISTRY_ONLY: opts.registryOnly ? "1" : "0",
      NPM_REGISTRY: "https://registry.example.test",
    };
    const result = spawnSync("bash", args, { cwd: REPO_ROOT, encoding: "utf8", env });
    const npmCalls = existsSync(npmLog)
      ? readFileSync(npmLog, "utf8").split("\n").filter(Boolean)
      : [];
    const curlCalls = existsSync(curlLog)
      ? readFileSync(curlLog, "utf8").split("\n").filter(Boolean)
      : [];
    return {
      status: result.status ?? -1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      npmCalls,
      curlCalls,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function npmPublishCalls(result: StubResult): string[] {
  return result.npmCalls.filter((call) => /(^|\s)publish(\s|$)/.test(call));
}

function registryBody(versions: string[], name = PACKAGE_NAME): string {
  return JSON.stringify({ name, versions: Object.fromEntries(versions.map((v) => [v, {}])) });
}

test("first publish is allowed when the package does not exist yet (404)", () => {
  const result = runScript({ status: "404" }, { registryOnly: true, extraArgs: ["--dry-run"] });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Registry state: new-package/);
  assert.deepEqual(npmPublishCalls(result), [], "registry-only check must not invoke npm publish");
  assert.equal(result.curlCalls.length, 1);
});

test("first publish is allowed when only the 0.0.0-stage placeholder exists", () => {
  const result = runScript(
    { status: "200", body: registryBody(["0.0.0-stage"]) },
    { registryOnly: true, extraArgs: ["--dry-run"] },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Registry state: new-version/);
  assert.deepEqual(npmPublishCalls(result), []);
});

test("a package with any other published version is rejected before any npm publish", () => {
  // Run the full script (not registry-only) to confirm it exits before the
  // install/publish path.
  const result = runScript(
    { status: "200", body: registryBody(["0.0.0-stage", "0.1.0"]) },
    { registryOnly: false },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /already has published versions/);
  assert.match(result.stderr, /release-plugin\.yml/);
  assert.match(result.stdout, /Registry state: existing-versions/);
  assert.deepEqual(npmPublishCalls(result), [], "npm publish must not run");
  // The only permitted npm invocation is the whoami auth check, if any.
  assert.equal(
    result.npmCalls.some((call) => call.startsWith("ci ") || call.startsWith("publish ")),
    false,
  );
});

test("an existing target version keeps the verify-only path and does not publish", () => {
  const result = runScript(
    { status: "200", body: registryBody(["0.0.0-stage", "0.1.0", TARGET_VERSION]) },
    { registryOnly: true, extraArgs: ["--dry-run"] },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Registry state: published/);
  assert.deepEqual(npmPublishCalls(result), []);
});

test("registry query failures exit non-zero without invoking npm publish", () => {
  const cases: Array<{ name: string; registry: RegistryCase }> = [
    { name: "curl exit failure", registry: { status: "000", failCurl: true } },
    { name: "unexpected HTTP 500", registry: { status: "500", body: "oops" } },
    { name: "malformed JSON", registry: { status: "200", body: "{not json" } },
    {
      name: "missing versions field",
      registry: { status: "200", body: JSON.stringify({ name: PACKAGE_NAME }) },
    },
  ];
  for (const { name, registry } of cases) {
    const result = runScript(registry, { registryOnly: false });
    assert.notEqual(result.status, 0, `${name}: expected non-zero exit`);
    assert.deepEqual(
      npmPublishCalls(result),
      [],
      `${name}: npm publish must not run, got: ${result.npmCalls.join(" | ")}`,
    );
  }
});

test("configure-trust-only configures npm Trusted Publisher for an existing package", () => {
  const result = runScript(
    { status: "200", body: registryBody(["0.0.0-stage", TARGET_VERSION]) },
    { registryOnly: false, extraArgs: ["--configure-trust-only"] },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Registry state: published/);
  assert.deepEqual(
    result.npmCalls.filter((call) => call.startsWith("trust ")),
    [
      `trust github ${PACKAGE_NAME} --repo holon-run/agentinbox --file release-plugin.yml ` +
        "--env plugin-release --allow-publish --registry=https://registry.example.test --yes",
    ],
  );
  assert.deepEqual(npmPublishCalls(result), [], "trust-only mode must not publish");
  assert.match(result.stdout, /Trusted Publisher configured for @holon-run\/agentinbox-plugin-github/);
});

test("configure-trust-only dry run prints the trust command without invoking npm trust", () => {
  const result = runScript(
    { status: "200", body: registryBody(["0.0.0-stage", TARGET_VERSION]) },
    { registryOnly: false, extraArgs: ["--dry-run", "--configure-trust-only"] },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    new RegExp(
      `\\[dry-run\\] would configure npm Trusted Publisher[\\s\\S]*npm trust github ${PACKAGE_NAME} ` +
        "--repo holon-run/agentinbox --file release-plugin.yml --env plugin-release " +
        "--allow-publish --registry=https://registry.example.test --yes",
    ),
  );
  assert.equal(
    result.npmCalls.some((call) => call.startsWith("trust ")),
    false,
    "dry-run must not invoke npm trust",
  );
});

test("configure-trust-only rejects a package that is not published on the registry yet", () => {
  const result = runScript(
    { status: "404" },
    { registryOnly: false, extraArgs: ["--configure-trust-only"] },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not published .* before configuring a Trusted Publisher/);
  assert.equal(
    result.npmCalls.some((call) => call.startsWith("trust ")),
    false,
    "trust setup must not run for a missing package",
  );
});
