import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const REPO_ROOT = resolve(process.env.INIT_CWD ?? process.cwd());
const GUARD_SCRIPT = join(REPO_ROOT, "scripts", "run_plugin_tests.mjs");
const VALIDATE_SCRIPT = join(REPO_ROOT, "scripts", "validate_plugin_release.mjs");

const dynamicImport = new Function("specifier", "return import(specifier);") as (
  specifier: string,
) => Promise<Record<string, any>>;

async function loadGuard() {
  return dynamicImport(pathToFileURL(GUARD_SCRIPT).href);
}

async function loadValidator() {
  return dynamicImport(pathToFileURL(VALIDATE_SCRIPT).href);
}

function buildSummary({
  tests,
  suites = 0,
  pass = tests,
  fail = 0,
  cancelled = 0,
  skipped = 0,
  todo = 0,
}: {
  tests: number;
  suites?: number;
  pass?: number;
  fail?: number;
  cancelled?: number;
  skipped?: number;
  todo?: number;
}): string {
  return [
    `ℹ tests ${tests}`,
    `ℹ suites ${suites}`,
    `ℹ pass ${pass}`,
    `ℹ fail ${fail}`,
    `ℹ cancelled ${cancelled}`,
    `ℹ skipped ${skipped}`,
    `ℹ todo ${todo}`,
    "ℹ duration_ms 1234.567",
  ].join("\n");
}

test("plugin test guard baselines cover every release plugin", async () => {
  const { PLUGIN_TEST_BASELINES } = await loadGuard();
  const { RELEASE_PLUGINS } = await loadValidator();
  assert.deepEqual(
    Object.keys(PLUGIN_TEST_BASELINES).sort(),
    [...RELEASE_PLUGINS].sort(),
  );
  assert.equal(PLUGIN_TEST_BASELINES.github, 175);
});

test(".nvmrc and release-plugin.yml publish job stay synced on the patched Node 26 release", () => {
  const nvmrc = readFileSync(join(REPO_ROOT, ".nvmrc"), "utf8").trim();
  const releaseWorkflow = readFileSync(join(REPO_ROOT, ".github", "workflows", "release-plugin.yml"), "utf8");
  assert.equal(nvmrc, "26.15.1");
  const match = releaseWorkflow.match(/node-version:\s*['"]([^'"]+)['"]/);
  assert.ok(match, "expected hardcoded node-version in release-plugin.yml");
  assert.equal(match[1], nvmrc);
});

test("guard accepts a complete spec output meeting baseline, including closed nested subtests and ANSI escapes", async () => {
  const { evaluatePluginTestGuard } = await loadGuard();
  const output = [
    "\u001b[34m▶ suite with (parens)\u001b[39m",
    "  \u001b[32m✔ child one (1.23ms)\u001b[39m",
    "  ▶ nested subtest",
    "    ﹣ skipped child (0.12ms) # reason",
    "  ✔ nested subtest (2.34ms)",
    "✔ suite with (parens) (4.56ms)",
    "✔ #336: comment and review actions describe their object, not the parent lifecycle (0.50ms)",
    buildSummary({ tests: 175, suites: 1, pass: 174, skipped: 1 }),
  ].join("\n");

  const result = evaluatePluginTestGuard({ plugin: "github", output, exitCode: 0 });
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(result.summary.tests, 175);
  assert.equal(result.orphanStarts.length, 0);
});

test("guard fails on issue #409 signature: dropped count (155/175) and orphan ▶ line despite exitCode 0", async () => {
  const { evaluatePluginTestGuard } = await loadGuard();
  const output = [
    "✔ IssueCommentEvent on a PR conversation classifies as PR activity (0.149795ms)",
    "▶ #336: comment and review actions describe their object, not the parent lifecycle",
    "✔ #300: repo initialization snapshots all pages; later known pages do not stop the scan (36.597413ms)",
    buildSummary({ tests: 155, pass: 155 }),
  ].join("\n");

  const result = evaluatePluginTestGuard({ plugin: "github", output, exitCode: 0 });
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((e: string) => /reported ℹ tests 155, below baseline 175 \(missing 20 test\(s\)\)/.test(e)),
    `unexpected errors: ${result.errors.join("; ")}`,
  );
  assert.ok(
    result.errors.some((e: string) => /1 unclosed "▶" test line\(s\).*#336: comment and review actions/.test(e)),
    `unexpected errors: ${result.errors.join("; ")}`,
  );
});

test("guard fails when an orphan ▶ line occurs even if total test count meets baseline", async () => {
  const { evaluatePluginTestGuard } = await loadGuard();
  const output = [
    "▶ unfinished test with dropped completion event",
    buildSummary({ tests: 175, pass: 175 }),
  ].join("\n");

  const result = evaluatePluginTestGuard({ plugin: "github", output, exitCode: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.orphanStarts.length, 1);
  assert.match(result.errors[0], /unclosed "▶"/);
});

test("guard fails when Node test runner summary lines are missing or inconsistent", async () => {
  const { evaluatePluginTestGuard } = await loadGuard();

  const missingSummary = evaluatePluginTestGuard({
    plugin: "github",
    output: "✔ only one test line and truncated stdout\n",
    exitCode: 0,
  });
  assert.equal(missingSummary.ok, false);
  assert.ok(missingSummary.errors.some((e: string) => /missing Node test runner summary/.test(e)));

  const mismatched = evaluatePluginTestGuard({
    plugin: "github",
    output: buildSummary({ tests: 175, pass: 170, fail: 0 }),
    exitCode: 0,
  });
  assert.equal(mismatched.ok, false);
  assert.ok(mismatched.errors.some((e: string) => /summary count mismatch/.test(e)));
});

test("CLI --check-log fails with non-zero exit code on simulated count drop and succeeds on complete log", () => {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), "agentinbox-test-guard-"));
  const badLog = join(scratch, "dropped.log");
  const goodLog = join(scratch, "complete.log");
  try {
    writeFileSync(
      badLog,
      [
        "✔ IssueCommentEvent on a PR conversation classifies as PR activity (0.149795ms)",
        "▶ #336: comment and review actions describe their object, not the parent lifecycle",
        buildSummary({ tests: 155, pass: 155 }),
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      goodLog,
      [
        "✔ IssueCommentEvent on a PR conversation classifies as PR activity (0.149795ms)",
        buildSummary({ tests: 175, pass: 175 }),
      ].join("\n"),
      "utf8",
    );

    const bad = spawnSync(process.execPath, [GUARD_SCRIPT, "github", "--check-log", badLog], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /below baseline 175 \(missing 20 test\(s\)\)/);
    assert.match(bad.stderr, /unclosed "▶"/);

    const good = spawnSync(process.execPath, [GUARD_SCRIPT, "github", "--check-log", goodLog], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.equal(good.status, 0, good.stderr);
    assert.match(good.stdout, /plugins\/github-mcp OK: 175\/175 passed \(baseline >= 175/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
