#!/usr/bin/env node
/**
 * Real-scheduler replay coalescing verification for agentinbox#376.
 *
 * Loads the built `agentinbox-github-mcp` plugin (npm tarball install, the
 * same artifact form CI validates) into a real `holon serve` daemon, points
 * the plugin at an offline loopback GitHub fixture (no production
 * credentials), and proves:
 *
 * 1. Fixed plugin (descriptor `_meta.io.holon.consumption`): two authorized
 *    subscriptions with the same query, arguments and converged cursor issue
 *    ONE `events/poll` per round (MCP calls counted from the plugin trace),
 *    each subscription receiving, checkpointing and ACKing independently.
 * 2. Old plugin without the declaration (published npm version): the same
 *    setup stays isolated — two upstream fetches per round.
 * 3. Different upstream arguments (another repository) never merge.
 * 4. Coalescing survives a daemon restart through the persisted cursor.
 *
 * MCP call counts and upstream HTTP request counts are recorded separately
 * and never assumed equal. Requires a `holon` binary built from a commit that
 * includes holon-run/holon#5554 (replayable stream scheduler).
 *
 * Usage:
 *   node scripts/verify_holon_replay_coalescing.mjs --holon <path-to-holon>
 * Options:
 *   --holon <path>          holon binary (default: `holon` on PATH)
 *   --before <npm-spec>     pre-fix plugin spec (default @holon-run/agentinbox-plugin-github@0.1.0)
 *   --only <after|before>   run a single scenario
 *   --keep                  keep the work directory
 *   --workdir <dir>         work directory (default: fresh temp dir)
 */

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const PLUGIN_DIR = join(REPO_ROOT, "plugins", "github-mcp");

const EVENT = "github.repo.ci_runs";
const REPO_A = "demo/project";
const REPO_B = "other/repo";
const AGENT_A = "verify-a";
const AGENT_B = "verify-b";
const POLL_INTERVAL_SECS = 5; // schema minimum; one round per interval
const SUB_ARGS = JSON.stringify({ repo: REPO_A, pollIntervalSecs: POLL_INTERVAL_SECS });

function argValue(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function freePort() {
  return new Promise((resolvePromise, reject) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolvePromise(port));
    });
    probe.on("error", reject);
  });
}

/** Offline GitHub + OpenAI loopback: counters are the upstream evidence. */
function startFixture() {
  const runs = new Map([[REPO_A, []], [REPO_B, []]]);
  const counts = new Map();
  const bump = (key) => counts.set(key, (counts.get(key) ?? 0) + 1);
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://fixture.invalid");
    const segments = url.pathname.split("/").filter(Boolean);
    if (url.pathname === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: "gpt-5.4", object: "model" }] }));
      return;
    }
    if (url.pathname === "/v1/responses") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        id: "resp_fixture", object: "response", created_at: 0, status: "completed", model: "gpt-5.4",
        output: [{ type: "message", id: "msg_fixture", role: "assistant", status: "completed",
          content: [{ type: "output_text", text: "ok", annotations: [] }] }],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      }));
      return;
    }
    if (request.method === "GET" && segments[0] === "repos" && segments[3] === "actions" && segments[4] === "runs") {
      const repo = `${segments[1]}/${segments[2]}`;
      bump(`GET /repos/${repo}/actions/runs`);
      const list = runs.get(repo) ?? [];
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ total_count: list.length, workflow_runs: list }));
      return;
    }
    bump(`OTHER ${request.method} ${url.pathname}`);
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ message: `fixture has no route ${request.method} ${url.pathname}` }));
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolvePromise({
        url: `http://127.0.0.1:${port}`,
        addRun(repo, run) {
          runs.get(repo).push(run);
        },
        counts() {
          return Object.fromEntries(counts);
        },
        count(key) {
          return counts.get(key) ?? 0;
        },
        reset() {
          for (const repo of runs.keys()) {
            runs.set(repo, []);
          }
          counts.clear();
        },
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function fixtureRun(id, status, conclusion, offsetSecs) {
  const at = (offset) => new Date(Date.now() + offset).toISOString();
  return {
    id, run_number: id, run_attempt: 1, workflow_id: 900, name: "fixture-ci",
    display_title: `fixture run ${id}`, head_branch: "main", head_sha: `f${String(id).padStart(7, "0")}`,
    event: "push", status, conclusion,
    html_url: `https://github.test/demo/project/actions/runs/${id}`,
    pull_requests: [], created_at: at(-offsetSecs * 1000), updated_at: at(-offsetSecs * 1000 / 2),
  };
}

function readTrace(tracePath) {
  if (!existsSync(tracePath)) {
    return [];
  }
  const entries = [];
  for (const line of readFileSync(tracePath, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      // A partially written trailing line is not evidence yet.
    }
  }
  return entries;
}

const pollEntries = (tracePath) =>
  readTrace(tracePath).filter((entry) => entry.method === "events/poll" && entry.repo !== null);

const repoAPolls = (tracePath) => pollEntries(tracePath).filter((entry) => entry.repo === REPO_A);

async function countPluginProcesses(installDir) {
  try {
    const { stdout } = await run("ps", ["-eo", "args="], { timeout: 5000 });
    return stdout
      .split("\n")
      .filter((line) => line.includes(installDir) && (line.includes("agentinbox-github-mcp") || line.includes("dist/src/server.js")))
      .length;
  } catch {
    return null;
  }
}

function run(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, options.timeout ?? 120_000);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolvePromise({ stdout, stderr, code });
      } else {
        reject(new Error(`${command} ${args.join(" ")} exited ${code}\nstdout: ${stdout.slice(-2000)}\nstderr: ${stderr.slice(-2000)}`));
      }
    });
    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
      child.stdin.end();
    } else {
      child.stdin.end();
    }
  });
}

async function installPlugin(dir, source) {
  mkdirSync(dir, { recursive: true });
  await run("npm", ["init", "-y"], { cwd: dir, timeout: 120_000 });
  await run("npm", ["install", source], { cwd: dir, timeout: 300_000 });
  const manifest = JSON.parse(readFileSync(join(dir, "node_modules", "@holon-run", "agentinbox-plugin-github", "package.json"), "utf8"));
  return {
    bin: join(dir, "node_modules", ".bin", "agentinbox-github-mcp"),
    installDir: resolve(dir),
    version: manifest.version,
    source,
  };
}

async function packFixedPlugin(workdir) {
  await run("npm", ["run", "build", "--workspace", "plugins/github-mcp"], { cwd: REPO_ROOT, timeout: 180_000 });
  const packOut = await run("npm", [
    "pack", "--workspace", "plugins/github-mcp", "--pack-destination", workdir, "--json",
  ], { cwd: REPO_ROOT, timeout: 120_000 });
  const filename = JSON.parse(packOut.stdout)[0].filename;
  return join(workdir, filename);
}

class Daemon {
  constructor(holonBin, home, port, token, logs) {
    Object.assign(this, { holonBin, home, port, token, logs });
    this.child = null;
  }

  get httpAddr() {
    return `127.0.0.1:${this.port}`;
  }

  spawn(env) {
    if (this.child) {
      throw new Error("daemon already running");
    }
    this.env = env;
    const child = spawn(this.holonBin, [
      "serve", "--listen", this.httpAddr, "--token-file", join(this.home, "control.token"),
      "--web-dist", "ui", "--desktop-integration=false",
    ], {
      cwd: this.home,
      detached: true,
      env,
      stdio: ["ignore", this.logs.stdout.fd, this.logs.stderr.fd],
    });
    this.child = child;
    return child;
  }

  async waitReady(timeoutMs = 180_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.child?.exitCode !== null) {
        throw new Error(`daemon exited early (${this.child?.exitCode}); see ${this.logs.stderr.path}`);
      }
      try {
        const response = await fetch(`http://${this.httpAddr}/health`);
        if (response.ok) {
          return;
        }
      } catch {
        // Not listening yet.
      }
      await sleep(500);
    }
    throw new Error(`daemon not ready within ${timeoutMs}ms; see ${this.logs.stderr.path}`);
  }

  async stop() {
    if (!this.child) {
      return;
    }
    const pid = this.child.pid;
    this.child = null;
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      // Already gone.
    }
    await sleep(1500);
  }

  cli(args, options = {}) {
    return run(this.holonBin, args, {
      ...options,
      cwd: this.home,
      timeout: options.timeout ?? 120_000,
      env: {
        ...options.env,
        ...this.env,
        HOME: this.home,
        HOLON_HOME: this.home,
        HOLON_HTTP_ADDR: this.httpAddr,
        HOLON_CONTROL_TOKEN: this.token,
        HOLON_AGENT_ID: AGENT_A,
      },
    });
  }
}

async function inboxEntries(daemon, agent) {
  const { stdout } = await daemon.cli(["inbox", "read", "--agent", agent]);
  const parsed = JSON.parse(stdout);
  return (parsed.entries ?? []).map((group) => group.latest ?? group);
}

const entryId = (entry) => entry?.entry?.entry_id ?? entry?.entry_id ?? entry?.id;

async function inboxUnread(daemon, agent) {
  const { stdout } = await daemon.cli(["inbox", "status", "--agent", agent]);
  const parsed = JSON.parse(stdout);
  return parsed.unread_count ?? parsed.unread ?? null;
}

async function setupSubscriptions(daemon, plugin) {
  // The HTTP health endpoint can answer before the control API is ready
  // (HTTP 503 on the unix socket); retry the first CLI call until the
  // control plane is actually serving.
  await waitUntil(async () => {
    try {
      await daemon.cli(["config", "credentials", "set", "gh-fixture", "--kind", "api_key", "--stdin"], {
        stdin: "fixture-token\n",
      });
      return true;
    } catch {
      return false;
    }
  }, 90_000, "daemon control API readiness");
  for (const agent of [AGENT_A, AGENT_B]) {
    await daemon.cli(["agent", "create", agent]);
  }
  await daemon.cli([
    "config", "connector", "add", "github-verify", "--mcp-stdio", plugin.bin,
    "--env", `GITHUB_API_URL=${plugin.fixtureUrl}`,
    "--env", `AGENTINBOX_MCP_TRACE=${plugin.tracePath}`,
    "--credential", "gh-fixture", "--min-poll-interval-ms", "1000",
  ]);
  for (const agent of [AGENT_A, AGENT_B]) {
    await daemon.cli(["config", "connector", "bind", "--agent", agent, "--connector", "github-verify", "--event", EVENT]);
  }
  for (const agent of [AGENT_A, AGENT_B]) {
    await daemon.cli([
      "inbox", "sub", "--agent", agent, "add", EVENT, "--connector", "github-verify",
      "--args-json", SUB_ARGS, "--policy", "quiet",
    ]);
  }
}

async function waitUntil(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function deliverAndAckRun(daemon, fixture, runId, label) {
  fixture.addRun(REPO_A, fixtureRun(runId, "completed", "success", 90));
  const seen = {};
  const matchesRun = (entry) => JSON.stringify(entry).includes(`workflow_run:${runId}`);
  await waitUntil(async () => {
    for (const agent of [AGENT_A, AGENT_B]) {
      const entries = await inboxEntries(daemon, agent);
      const matched = entries.filter(matchesRun);
      seen[agent] = matched.length;
    }
    // #376 review: exactly one delivery per agent; duplicates must fail.
    return seen[AGENT_A] === 1 && seen[AGENT_B] === 1;
  }, 60_000, `delivery of run ${runId} to both inboxes (${JSON.stringify(seen)})`);
  const acked = {};
  for (const agent of [AGENT_A, AGENT_B]) {
    const entries = await inboxEntries(daemon, agent);
    for (const entry of entries) {
      if (matchesRun(entry)) {
        await daemon.cli(["inbox", "ack", "--agent", agent, "--id", entryId(entry)]);
      }
    }
    const unread = await inboxUnread(daemon, agent);
    acked[agent] = unread;
  }
  return { delivered: seen, unreadAfterAck: acked, label };
}

function summarizeWindow(traceBefore, traceAfter, upstreamBefore, upstreamAfter) {
  const windowEntries = traceAfter.slice(traceBefore.length);
  const polls = windowEntries.length;
  const pids = new Set(windowEntries.map((entry) => entry.pid));
  return { mcpPolls: polls, distinctPluginPids: pids.size, upstreamGets: upstreamAfter - upstreamBefore };
}

/**
 * One scenario: fresh daemon home, two subscriptions, steady-state window,
 * delivery + independent ACK, different-arguments boundary. `restart` adds a
 * daemon restart with the persisted cursors and a second delivery.
 */
async function runScenario({ name, plugin, fixture, holonBin, workdir, hasTrace, restart }) {
  const home = join(workdir, `${name}-home`);
  mkdirSync(join(home, "run"), { recursive: true });
  mkdirSync(join(home, "ui"), { recursive: true });
  writeFileSync(join(home, "ui", "index.html"), "verify\n");
  const token = `verify-${randomUUID()}`;
  writeFileSync(join(home, "control.token"), `${token}\n`);
  const { openSync } = await import("node:fs");
  const logs = {
    stdout: { path: join(workdir, `${name}-daemon.stdout.log`), fd: openSync(join(workdir, `${name}-daemon.stdout.log`), "a") },
    stderr: { path: join(workdir, `${name}-daemon.stderr.log`), fd: openSync(join(workdir, `${name}-daemon.stderr.log`), "a") },
  };
  const daemon = new Daemon(holonBin, home, await freePort(), token, logs);
  const daemonEnv = () => ({
    PATH: process.env.PATH,
    HOME: home,
    HOLON_HOME: home,
    HOLON_WORKSPACE_DIR: home,
    HOLON_SOCKET_PATH: join(home, "run", "control.sock"),
    HOLON_AGENT_ID: AGENT_A,
    HOLON_MODEL: "openai/gpt-5.4",
    OPENAI_API_KEY: "fixture-fake",
    OPENAI_BASE_URL: fixture.url,
    HOLON_CONTROL_AUTH_MODE: "required",
    HOLON_CONTROL_TOKEN: token,
    RUST_LOG: "info",
  });

  // A fresh scenario needs a fresh upstream: leftover runs from a previous
  // scenario would be absorbed into the first poll's baseline and never
  // count as new events.
  fixture.reset();
  daemon.spawn(daemonEnv());
  await daemon.waitReady();
  const scenario = { name, plugin: { version: plugin.version, source: plugin.source }, phases: {} };
  try {
    await setupSubscriptions(daemon, { ...plugin, fixtureUrl: fixture.url, tracePath: plugin.tracePath });
    // Initial settle: first independent poll per subscription, then cursor
    // convergence and the first coalesced (or isolated) rounds.
    await waitUntil(async () => fixture.count(`GET /repos/${REPO_A}/actions/runs`) >= 4, 60_000, "initial poll rounds");

    scenario.phases.delivery = await deliverAndAckRun(daemon, fixture, 5001, "first run");

    const traceBefore = repoAPolls(plugin.tracePath).length;
    const upstreamBefore = fixture.count(`GET /repos/${REPO_A}/actions/runs`);
    await sleep(20_000);
    const window = summarizeWindow(
      repoAPolls(plugin.tracePath).slice(0, traceBefore),
      repoAPolls(plugin.tracePath),
      upstreamBefore,
      fixture.count(`GET /repos/${REPO_A}/actions/runs`),
    );
    const rounds = 20_000 / (POLL_INTERVAL_SECS * 1000);
    window.expectedRounds = rounds;
    window.processCensus = await countPluginProcesses(plugin.installDir);
    scenario.phases.steadyWindow = window;

    // Boundary: a third subscription with different upstream arguments must
    // never merge into the REPO_A stream.
    await daemon.cli(["config", "connector", "bind", "--agent", AGENT_A, "--connector", "github-verify", "--event", EVENT]);
    await daemon.cli([
      "inbox", "sub", "--agent", AGENT_A, "add", EVENT, "--connector", "github-verify",
      "--args-json", JSON.stringify({ repo: REPO_B, pollIntervalSecs: POLL_INTERVAL_SECS }), "--policy", "quiet",
    ]);
    const boundaryTraceBefore = pollEntries(plugin.tracePath).length;
    await waitUntil(async () => fixture.count(`GET /repos/${REPO_B}/actions/runs`) >= 2, 60_000, "boundary subscription polls");
    const boundary = {
      repoBUpstreamGets: fixture.count(`GET /repos/${REPO_B}/actions/runs`),
      repoBTracePolls: hasTrace ? pollEntries(plugin.tracePath).slice(boundaryTraceBefore).filter((entry) => entry.repo === REPO_B).length : null,
      repoATracePolls: hasTrace ? pollEntries(plugin.tracePath).slice(boundaryTraceBefore).filter((entry) => entry.repo === REPO_A).length : null,
    };
    scenario.phases.boundary = boundary;

    if (restart) {
      await daemon.stop();
      // #376 review: the checkpoint cursor the host must resume from is the
      // cursor of the last recorded repo A poll before the restart.
      const pollsBeforeRestart = repoAPolls(plugin.tracePath);
      const lastCursorBeforeRestart = pollsBeforeRestart[pollsBeforeRestart.length - 1]?.cursor ?? null;
      daemon.spawn(daemonEnv());
      await daemon.waitReady();
      await waitUntil(async () => repoAPolls(plugin.tracePath).length > pollsBeforeRestart.length,
        90_000, "first repo A poll after restart");
      const firstPollAfterRestart = repoAPolls(plugin.tracePath)[pollsBeforeRestart.length];
      // Cursor degraded to null would silently replay history; the first
      // post-restart poll must carry the exact checkpoint cursor.
      if (typeof lastCursorBeforeRestart !== "string" || lastCursorBeforeRestart.length === 0) {
        throw new Error("no checkpoint cursor recorded before restart");
      }
      if (firstPollAfterRestart?.cursor !== lastCursorBeforeRestart) {
        throw new Error("first post-restart poll cursor does not match the pre-restart checkpoint");
      }
      const restartTraceBefore = repoAPolls(plugin.tracePath).length;
      const restartUpstreamBefore = fixture.count(`GET /repos/${REPO_A}/actions/runs`);
      await waitUntil(async () => fixture.count(`GET /repos/${REPO_A}/actions/runs`) >= restartUpstreamBefore + 2, 90_000, "polls resume after restart");
      // Run 5001 was delivered and acked before the restart; a replay must
      // not re-deliver it as a new unread entry.
      for (const agent of [AGENT_A, AGENT_B]) {
        const redelivered = (await inboxEntries(daemon, agent))
          .filter((entry) => JSON.stringify(entry).includes("workflow_run:5001")
            && entry.acked_at === null && entry.ackedAt === undefined);
        if (redelivered.length > 0) {
          throw new Error(`run 5001 was re-delivered after restart to ${agent}`);
        }
      }
      scenario.phases.deliveryAfterRestart = await deliverAndAckRun(daemon, fixture, 5002, "second run");
      await sleep(10_000);
      scenario.phases.restartWindow = summarizeWindow(
        repoAPolls(plugin.tracePath).slice(0, restartTraceBefore),
        repoAPolls(plugin.tracePath),
        restartUpstreamBefore,
        fixture.count(`GET /repos/${REPO_A}/actions/runs`),
      );
      scenario.phases.restartWindow.processCensus = await countPluginProcesses(plugin.installDir);
    }
  } finally {
    await daemon.stop();
  }
  return scenario;
}

function assertScenario(scenario, expectCoalesced) {
  const failures = [];
  const { phases } = scenario;
  const w = phases.steadyWindow;
  const rounds = w.expectedRounds;

  for (const agent of [AGENT_A, AGENT_B]) {
    if ((phases.delivery.delivered[agent] ?? 0) < 1) {
      failures.push(`${scenario.name}: agent ${agent} did not receive the fed run`);
    }
    if (phases.delivery.unreadAfterAck[agent] !== 0) {
      failures.push(`${scenario.name}: agent ${agent} unread != 0 after ACK (${phases.delivery.unreadAfterAck[agent]})`);
    }
  }

  if (expectCoalesced) {
    if (!(w.mcpPolls >= rounds - 1 && w.mcpPolls <= rounds + 1)) {
      failures.push(`${scenario.name}: expected ~${rounds} coalesced polls in window, got ${w.mcpPolls}`);
    }
    if (w.distinctPluginPids !== 1) {
      failures.push(`${scenario.name}: expected one coalesced plugin process, trace shows ${w.distinctPluginPids} pids`);
    }
    if (w.upstreamGets !== w.mcpPolls) {
      failures.push(`${scenario.name}: upstream GETs (${w.upstreamGets}) should equal MCP polls (${w.mcpPolls}) for this single-page fixture`);
    }
    if (w.processCensus !== null && w.processCensus !== 1) {
      failures.push(`${scenario.name}: process census expected 1, got ${w.processCensus}`);
    }
  } else {
    if (!(w.upstreamGets >= 2 * (rounds - 1))) {
      failures.push(`${scenario.name}: expected >=${2 * (rounds - 1)} isolated upstream fetches in window, got ${w.upstreamGets}`);
    }
    if (w.processCensus !== null && w.processCensus < 2) {
      failures.push(`${scenario.name}: process census expected >=2 isolated workers, got ${w.processCensus}`);
    }
    w.mcpPollsInferredFromUpstream = w.upstreamGets;
  }

  const boundary = phases.boundary;
  if (!boundary || boundary.repoBUpstreamGets < 2) {
    failures.push(`${scenario.name}: boundary subscription did not poll repo B`);
  }
  if (expectCoalesced && boundary && boundary.repoBTracePolls !== null && boundary.repoBTracePolls < 2) {
    failures.push(`${scenario.name}: boundary trace polls for repo B missing`);
  }

  if (phases.deliveryAfterRestart) {
    for (const agent of [AGENT_A, AGENT_B]) {
      if ((phases.deliveryAfterRestart.delivered[agent] ?? 0) < 1) {
        failures.push(`${scenario.name}: agent ${agent} did not receive the post-restart run`);
      }
      if (phases.deliveryAfterRestart.unreadAfterAck[agent] !== 0) {
        failures.push(`${scenario.name}: agent ${agent} unread != 0 after post-restart ACK`);
      }
    }
    const rw = phases.restartWindow;
    if (expectCoalesced && rw.distinctPluginPids !== 1) {
      failures.push(`${scenario.name}: post-restart window shows ${rw.distinctPluginPids} pids, expected 1`);
    }
    // #376 review: every MCP poll of repo A must map to exactly one upstream
    // GET in this single-page fixture, both coalesced and isolated.
    if (expectCoalesced && rw.upstreamGets !== rw.mcpPolls) {
      failures.push(`${scenario.name}: post-restart upstream GETs (${rw.upstreamGets}) should equal MCP polls (${rw.mcpPolls})`);
    }
    if (!expectCoalesced && rw.upstreamGets < rw.mcpPolls) {
      failures.push(`${scenario.name}: post-restart upstream GETs (${rw.upstreamGets}) below MCP polls (${rw.mcpPolls})`);
    }
  }
  return failures;
}

async function main() {
  const holonBin = argValue("holon", "holon");
  const beforeSpec = argValue("before", "@holon-run/agentinbox-plugin-github@0.1.0");
  const only = argValue("only", null);
  const keep = process.argv.includes("--keep");
  const workdir = argValue("workdir", null) ?? mkdtempSync(join(tmpdir(), "holon-replay-verify-"));
  mkdirSync(workdir, { recursive: true });
  console.error(`workdir: ${workdir}`);

  const holonVersion = (await run(holonBin, ["--version"])).stdout.trim();
  console.error(`holon: ${holonVersion}`);

  const fixture = await startFixture();
  console.error(`fixture: ${fixture.url}`);
  const scenarios = [];
  let failures = [];
  try {
    if (!only || only === "after") {
      const tarball = await packFixedPlugin(workdir);
      const installDir = join(workdir, "after-install");
      const plugin = await installPlugin(installDir, tarball);
      const tracePath = join(workdir, "after-trace.jsonl");
      rmSync(tracePath, { force: true });
      const after = await runScenario({
        name: "after", plugin: { ...plugin, tracePath }, fixture, holonBin, workdir,
        hasTrace: true, restart: true,
      });
      scenarios.push(after);
      failures.push(...assertScenario(after, true));
    }
    if (!only || only === "before") {
      const installDir = join(workdir, "before-install");
      const plugin = await installPlugin(installDir, beforeSpec);
      const tracePath = join(workdir, "before-trace.jsonl");
      rmSync(tracePath, { force: true });
      const before = await runScenario({
        name: "before", plugin: { ...plugin, tracePath }, fixture, holonBin, workdir,
        hasTrace: false, restart: false,
      });
      scenarios.push(before);
      failures.push(...assertScenario(before, false));
    }
  } finally {
    await fixture.close();
  }

  const report = {
    generatedAt: new Date().toISOString(),
    holon: holonVersion,
    event: EVENT,
    pollIntervalSecs: POLL_INTERVAL_SECS,
    note: "MCP call counts come from the plugin AGENTINBOX_MCP_TRACE file; upstream counts from the loopback fixture. The pre-fix binary has no trace, so its MCP poll count is inferred from the 1:1 single-page upstream mapping of this fixture.",
    scenarios,
    verdict: failures.length === 0 ? "PASS" : "FAIL",
    failures,
  };
  writeFileSync(join(workdir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  if (failures.length > 0) {
    process.exitCode = 1;
  }
  if (!keep && failures.length === 0) {
    // Keep the workdir on failure for diagnostics; drop it on success.
    rmSync(workdir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`verify failed: ${error instanceof Error ? error.stack : String(error)}`);
  process.exitCode = 1;
});
