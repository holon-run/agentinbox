import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, "..");

// Minimum expected Node test-runner case counts (`ℹ tests <N>`) per plugin workspace.
// Update the entry when intentionally adding or removing tests in a plugin so CI
// catches silent test-event drops (such as nodejs/node#67149 under --test-force-exit).
export const PLUGIN_TEST_BASELINES = Object.freeze({
  email: 83,
  feed: 47,
  feishu: 24,
  gitea: 13,
  github: 175,
  ntfy: 60,
  telegram: 42,
  wecom: 13,
});

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/g;
const OPEN_START_RE = /^(\s*)▶ (.+)$/;
const CLOSE_WITH_DURATION_RE = /^(\s*)(?:✔|✖|﹣|⨯|⊘) (.+?) \(\d+(?:\.\d+)?ms\)(?: # .*)?$/;
const CLOSE_WITHOUT_DURATION_RE = /^(\s*)(?:✔|✖|﹣|⨯|⊘) (.+?)(?: # (?:SKIP|TODO).*)?$/;
const SUMMARY_FIELD_RE = /^ℹ (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)$/;
const REQUIRED_SUMMARY_FIELDS = ["tests", "pass", "fail", "cancelled", "skipped", "todo"];

export function stripAnsi(text) {
  return String(text).replace(ANSI_ESCAPE_RE, "");
}

export function parseSpecReporterOutput(output) {
  const cleaned = stripAnsi(output).replace(/\r\n/g, "\n");
  const lines = cleaned.split("\n");
  const openStarts = [];
  const summary = {
    tests: null,
    suites: null,
    pass: null,
    fail: null,
    cancelled: null,
    skipped: null,
    todo: null,
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const summaryMatch = SUMMARY_FIELD_RE.exec(line);
    if (summaryMatch) {
      summary[summaryMatch[1]] = Number.parseInt(summaryMatch[2], 10);
      continue;
    }

    const openMatch = OPEN_START_RE.exec(line);
    if (openMatch) {
      openStarts.push({ indent: openMatch[1], name: openMatch[2], line: i + 1 });
      continue;
    }

    const closeMatch = CLOSE_WITH_DURATION_RE.exec(line) ?? CLOSE_WITHOUT_DURATION_RE.exec(line);
    if (closeMatch) {
      const [, indent, name] = closeMatch;
      for (let j = openStarts.length - 1; j >= 0; j--) {
        if (openStarts[j].indent === indent && openStarts[j].name === name) {
          openStarts.splice(j, 1);
          break;
        }
      }
    }
  }

  return { summary, orphanStarts: openStarts };
}

export function resolveBaseline(plugin, minTestsOverride) {
  if (!Object.hasOwn(PLUGIN_TEST_BASELINES, plugin)) {
    throw new Error(
      `Unsupported plugin "${plugin}". Expected one of: ${Object.keys(PLUGIN_TEST_BASELINES).join(", ")}.`,
    );
  }
  if (minTestsOverride === undefined || minTestsOverride === null) {
    return PLUGIN_TEST_BASELINES[plugin];
  }
  if (!Number.isInteger(minTestsOverride) || minTestsOverride <= 0) {
    throw new Error(`Invalid --min-tests value "${minTestsOverride}". Expected a positive integer.`);
  }
  return minTestsOverride;
}

export function evaluatePluginTestGuard({ plugin, output, exitCode = 0, signal = null, minTests }) {
  const baseline = resolveBaseline(plugin, minTests);
  const { summary, orphanStarts } = parseSpecReporterOutput(output);
  const errors = [];

  if (signal) {
    errors.push(`test runner terminated by signal ${signal}`);
  } else if (exitCode !== 0) {
    errors.push(`test runner exited with status ${exitCode}`);
  }

  const missingFields = REQUIRED_SUMMARY_FIELDS.filter((field) => summary[field] === null);
  if (missingFields.length > 0) {
    errors.push(
      `missing Node test runner summary line(s): ${missingFields.map((field) => `ℹ ${field}`).join(", ")}`,
    );
  } else {
    if (summary.fail > 0) {
      errors.push(`reported ℹ fail ${summary.fail} (expected 0)`);
    }
    if (summary.cancelled > 0) {
      errors.push(`reported ℹ cancelled ${summary.cancelled} (expected 0)`);
    }
    const accounted = summary.pass + summary.fail + summary.cancelled + summary.skipped + summary.todo;
    if (accounted !== summary.tests) {
      errors.push(
        `summary count mismatch: ℹ tests ${summary.tests} !== pass+fail+cancelled+skipped+todo (${accounted})`,
      );
    }
    if (summary.tests < baseline) {
      const missingCount = baseline - summary.tests;
      errors.push(
        `reported ℹ tests ${summary.tests}, below baseline ${baseline} (missing ${missingCount} test(s)); refusing possible silent test event drop`,
      );
    }
  }

  if (orphanStarts.length > 0) {
    const sample = orphanStarts.map((item) => `"${item.name}" (line ${item.line})`).join(", ");
    errors.push(`detected ${orphanStarts.length} unclosed "▶" test line(s) without completion: ${sample}`);
  }

  return {
    ok: errors.length === 0,
    plugin,
    workspace: `plugins/${plugin}-mcp`,
    baseline,
    summary,
    orphanStarts,
    errors,
  };
}

function parseCliArgs(argv) {
  let plugin = "";
  let minTests;
  let checkLog = "";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--min-tests") {
      const raw = argv[++i];
      if (raw === undefined || !/^[1-9]\d*$/.test(raw)) {
        throw new Error(`Invalid --min-tests value "${raw ?? ""}". Expected a positive integer.`);
      }
      minTests = Number.parseInt(raw, 10);
      continue;
    }
    if (arg === "--check-log") {
      const raw = argv[++i];
      if (!raw) {
        throw new Error("Missing path after --check-log.");
      }
      checkLog = raw;
      continue;
    }
    if (arg.startsWith("--")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    if (plugin) {
      throw new Error(`Unexpected extra argument: ${arg}`);
    }
    plugin = arg;
  }

  if (!plugin) {
    throw new Error(
      `Usage: node scripts/run_plugin_tests.mjs <${Object.keys(PLUGIN_TEST_BASELINES).join("|")}> [--min-tests <n>] [--check-log <path>]`,
    );
  }

  return { plugin, minTests, checkLog };
}

function runNpmWorkspaceTest(workspace, { cwd = REPO_ROOT, stdout = process.stdout, stderr = process.stderr } = {}) {
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(npmCmd, ["test", "--workspace", workspace], {
      cwd,
      stdio: ["inherit", "pipe", "pipe"],
    });
    const stdoutChunks = [];
    child.stdout.on("data", (chunk) => {
      stdoutChunks.push(chunk);
      stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr.write(chunk);
    });
    child.on("error", rejectPromise);
    child.on("close", (code, signal) => {
      resolvePromise({
        exitCode: code ?? 1,
        signal,
        output: Buffer.concat(stdoutChunks).toString("utf8"),
      });
    });
  });
}

async function main(argv) {
  const { plugin, minTests, checkLog } = parseCliArgs(argv);
  const workspace = `plugins/${plugin}-mcp`;
  resolveBaseline(plugin, minTests);

  let exitCode = 0;
  let signal = null;
  let output = "";

  if (checkLog) {
    output = readFileSync(checkLog, "utf8");
  } else {
    const run = await runNpmWorkspaceTest(workspace);
    exitCode = run.exitCode;
    signal = run.signal;
    output = run.output;
  }

  const result = evaluatePluginTestGuard({ plugin, output, exitCode, signal, minTests });
  if (result.ok) {
    console.log(
      `[test-guard] ${result.workspace} OK: ${result.summary.pass}/${result.summary.tests} passed (baseline >= ${result.baseline}, fail=${result.summary.fail}, cancelled=${result.summary.cancelled}, orphanStarts=0)`,
    );
    return;
  }

  for (const error of result.errors) {
    console.error(`[test-guard] ${result.workspace} FAILED: ${error}`);
  }
  process.exit(exitCode !== 0 ? exitCode : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[test-guard] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
