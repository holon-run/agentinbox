import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { AdapterRegistry } from "../src/adapters";
import { AgentInboxClient } from "../src/client";
import { startControlServer } from "../src/control_server";
import { daemonStatus } from "../src/daemon";
import { createServer } from "../src/http";
import { DEFAULT_AGENTINBOX_PORT, resolveClientTransport, resolveDaemonPaths, resolveServeConfig } from "../src/paths";
import { Activation, InboxItem, SubscriptionPollResult } from "../src/model";
import { AgentInboxService } from "../src/service";
import { GithubCallClient } from "../src/sources/github";
import { UxcRemoteSourceClient } from "../src/sources/remote";
import { AgentInboxStore } from "../src/store";
import { TerminalDispatcher } from "../src/terminal";

class FakeGithubCallClient implements GithubCallClient {
  public calls: Array<Record<string, unknown>> = [];

  async call(args: Record<string, unknown>): Promise<{ data: unknown }> {
    this.calls.push(args);
    const payload = (args.payload ?? {}) as Record<string, unknown>;
    const owner = String(payload.owner ?? "holon-run");
    const repo = String(payload.repo ?? "agentinbox");
    const pullNumber = Number(payload.pull_number ?? 0);
    return {
      data: {
        head: {
          ref: `issue-${pullNumber}`,
          repo: { full_name: `${owner}/${repo}` },
        },
      },
    };
  }
}

class FakeRemoteSourceClient implements UxcRemoteSourceClient {
  public readonly ensuredSources: Array<{ namespace: string; sourceKey: string }> = [];
  public readonly stoppedSources: Array<{ namespace: string; sourceKey: string }> = [];
  private readonly managedStatuses = new Map<string, {
    namespace: string;
    source_key: string;
    run_id: string;
    stream_id: string;
    status: string;
    updated_at_unix: number;
    started_at_unix?: number | null;
    stopped_at_unix?: number | null;
    last_error?: string | null;
  }>();

  setManagedStatus(namespace: string, sourceKey: string, input: {
    status?: string;
    lastError?: string | null;
    updatedAtUnix?: number;
    startedAtUnix?: number | null;
    stoppedAtUnix?: number | null;
  }): void {
    const key = `${namespace}:${sourceKey}`;
    const current = this.managedStatuses.get(key) ?? {
      namespace,
      source_key: sourceKey,
      run_id: `run:${sourceKey}`,
      stream_id: `stream:${sourceKey}`,
      status: "running",
      updated_at_unix: Math.floor(Date.now() / 1000),
      started_at_unix: Math.floor(Date.now() / 1000),
      stopped_at_unix: null,
      last_error: null,
    };
    this.managedStatuses.set(key, {
      ...current,
      status: input.status ?? current.status,
      last_error: input.lastError !== undefined ? input.lastError : current.last_error ?? null,
      updated_at_unix: input.updatedAtUnix ?? current.updated_at_unix,
      started_at_unix: input.startedAtUnix !== undefined ? input.startedAtUnix : current.started_at_unix ?? null,
      stopped_at_unix: input.stoppedAtUnix !== undefined ? input.stoppedAtUnix : current.stopped_at_unix ?? null,
    });
  }

  async sourceEnsure(args: { namespace: string; sourceKey: string; spec: unknown }): Promise<{
    namespace: string;
    source_key: string;
    run_id: string;
    stream_id: string;
    status: string;
    reused: boolean;
    replaced_previous: boolean;
  }> {
    void args.spec;
    this.ensuredSources.push({ namespace: args.namespace, sourceKey: args.sourceKey });
    const ensured = {
      namespace: args.namespace,
      source_key: args.sourceKey,
      run_id: `run:${args.sourceKey}`,
      stream_id: `stream:${args.sourceKey}`,
      status: "running",
      reused: true,
      replaced_previous: false,
    };
    this.managedStatuses.set(`${args.namespace}:${args.sourceKey}`, {
      ...ensured,
      updated_at_unix: Math.floor(Date.now() / 1000),
      started_at_unix: Math.floor(Date.now() / 1000),
      stopped_at_unix: null,
      last_error: null,
    });
    return ensured;
  }

  async sourceStop(namespace: string, sourceKey: string): Promise<void> {
    this.stoppedSources.push({ namespace, sourceKey });
    const current = this.managedStatuses.get(`${namespace}:${sourceKey}`);
    if (current) {
      this.managedStatuses.set(`${namespace}:${sourceKey}`, {
        ...current,
        status: "stopped",
        updated_at_unix: Math.floor(Date.now() / 1000),
        stopped_at_unix: Math.floor(Date.now() / 1000),
        last_error: null,
      });
    }
    return;
  }

  async sourceDelete(_namespace: string, _sourceKey: string): Promise<void> {
    this.managedStatuses.delete(`${_namespace}:${_sourceKey}`);
    return;
  }

  async sourceStatus(namespace: string, sourceKey: string): Promise<{
    namespace: string;
    source_key: string;
    run_id: string;
    stream_id: string;
    spec_key: string;
    status: string;
    created_at_unix: number;
    updated_at_unix: number;
    started_at_unix?: number | null;
    stopped_at_unix?: number | null;
    last_error?: string | null;
  }> {
    const current = this.managedStatuses.get(`${namespace}:${sourceKey}`);
    if (!current) {
      throw new Error(`unknown managed source: ${namespace}/${sourceKey}`);
    }
    return {
      ...current,
      spec_key: `${namespace}:${sourceKey}`,
      created_at_unix: current.started_at_unix ?? current.updated_at_unix,
    };
  }

  async sourceList(): Promise<Array<{
    namespace: string;
    source_key: string;
    status: string;
    run_id: string;
    stream_id: string;
    updated_at_unix: number;
    last_error?: string | null;
  }>> {
    return Array.from(this.managedStatuses.values()).map((current) => ({
      namespace: current.namespace,
      source_key: current.source_key,
      status: current.status,
      run_id: current.run_id,
      stream_id: current.stream_id,
      updated_at_unix: current.updated_at_unix,
      last_error: current.last_error ?? null,
    }));
  }

  async streamRead(_args: { streamId: string; afterOffset?: number; limit?: number }): Promise<{
    stream_id: string;
    events: Array<{ stream_id: string; offset: number; ingested_at_unix: number; raw_payload: unknown }>;
    next_after_offset: number;
    has_more: boolean;
  }> {
    return {
      stream_id: "stream:noop",
      events: [],
      next_after_offset: 0,
      has_more: false,
    };
  }
}

function cliSubprocessEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = { ...env };
  if (next.AGENTINBOX_TEST_ALLOW_HOLON_ENV !== "1") {
    delete next.HOLON_RUNTIME;
    delete next.HOLON_AGENT_ID;
    delete next.HOLON_AGENT_HOME;
    delete next.HOLON_EXTERNAL_TRIGGER_URL;
  }
  delete next.AGENTINBOX_TEST_ALLOW_HOLON_ENV;
  return next;
}

function runCli(args: string[], env: NodeJS.ProcessEnv, timeout = 25_000, input?: string) {
  const repoDir = path.resolve(__dirname, "..");
  const childEnv = cliSubprocessEnv(env);
  return spawnSync("node", ["-r", "ts-node/register", "src/cli.ts", ...args], {
    cwd: repoDir,
    env: childEnv,
    encoding: "utf8",
    timeout,
    input,
  });
}

async function runCliAsync(args: string[], env: NodeJS.ProcessEnv, timeout = 25_000, input?: string): Promise<{
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  const repoDir = path.resolve(__dirname, "..");
  const childEnv = cliSubprocessEnv(env);
  return new Promise((resolve, reject) => {
    const child = spawn("node", ["-r", "ts-node/register", "src/cli.ts", ...args], {
      cwd: repoDir,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, timeout);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });

    if (input != null) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

function addCliSource(
  env: NodeJS.ProcessEnv,
  hostType: string,
  hostKey: string,
  streamKind: string,
  streamKey: string,
  configJson?: string,
) {
  const hostAddArgs = ["host", "add", hostType, hostKey];
  const hostAdd = runCli(hostAddArgs, env);
  assert.equal(hostAdd.status, 0, hostAdd.stderr);
  const host = JSON.parse(hostAdd.stdout) as { hostId: string };

  const sourceAddArgs = ["source", "add", host.hostId, streamKind, streamKey];
  if (configJson != null) {
    sourceAddArgs.push("--config-json", configJson);
  }
  const sourceAdd = runCli(sourceAddArgs, env);
  assert.equal(sourceAdd.status, 0, sourceAdd.stderr);
  return JSON.parse(sourceAdd.stdout) as { sourceId: string; hostId?: string };
}

test("cli version and help subcommands print text output", () => {
  const repoDir = path.resolve(__dirname, "..");
  const version = spawnSync("node", ["-r", "ts-node/register", "src/cli.ts", "--version"], {
    cwd: repoDir,
    encoding: "utf8",
  });
  assert.equal(version.status, 0);
  assert.match(version.stdout, /^agentinbox \d+\.\d+\.\d+/m);

  const helpInbox = spawnSync("node", ["-r", "ts-node/register", "src/cli.ts", "help", "inbox"], {
    cwd: repoDir,
    encoding: "utf8",
  });
  const inboxHelp = spawnSync("node", ["-r", "ts-node/register", "src/cli.ts", "inbox", "--help"], {
    cwd: repoDir,
    encoding: "utf8",
  });
  assert.equal(helpInbox.status, 0);
  assert.equal(inboxHelp.status, 0);
  assert.match(helpInbox.stdout, /agentinbox inbox/);
  assert.equal(helpInbox.stdout, inboxHelp.stdout);

  const helpSource = spawnSync("node", ["-r", "ts-node/register", "src/cli.ts", "help", "source"], {
    cwd: repoDir,
    encoding: "utf8",
  });
  assert.equal(helpSource.status, 0);
  assert.match(helpSource.stdout, /agentinbox source schema <sourceId>/);

  const followTemplateHelp = spawnSync("node", ["-r", "ts-node/register", "src/cli.ts", "follow", "github", "pr", "--help"], {
    cwd: repoDir,
    encoding: "utf8",
  });
  assert.equal(followTemplateHelp.status, 0, followTemplateHelp.stderr);
  assert.match(followTemplateHelp.stdout, /agentinbox follow <providerOrKind> <template>/);
  assert.match(followTemplateHelp.stdout, /agentinbox follow github pr/);
  assert.equal(followTemplateHelp.stderr, "");

  for (const group of ["agent", "source", "inbox", "deliver"]) {
    const bareGroup = spawnSync("node", ["-r", "ts-node/register", "src/cli.ts", group], {
      cwd: repoDir,
      encoding: "utf8",
    });
    assert.equal(bareGroup.status, 0, bareGroup.stderr);
    assert.match(bareGroup.stdout, new RegExp(`agentinbox ${group}`));
    assert.equal(bareGroup.stderr, "");
  }
});

test("cli accepts --json as a no-op compatibility flag on default JSON commands", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-json-compat-home-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%962",
    CODEX_THREAD_ID: "thread-json-compat",
  };

  try {
    const status = runCli(["status", "--json"], env);
    assert.equal(status.status, 0, status.stderr);
    const parsedStatus = JSON.parse(status.stdout) as {
      counts?: { agents?: number };
      diagnostics?: { database?: { quickCheck?: string }; daemon?: { status?: string } };
    };
    assert.equal(typeof parsedStatus.counts?.agents, "number");
    assert.equal(parsedStatus.diagnostics?.database?.quickCheck, "ok");
    assert.equal(parsedStatus.diagnostics?.daemon?.status, "running");

    const registered = runCli(["agent", "register"], env);
    assert.equal(registered.status, 0, registered.stderr);
    const agent = JSON.parse(registered.stdout) as { agent: { agentId: string } };

    const read = runCli(["inbox", "read", "--agent-id", agent.agent.agentId, "--json"], env);
    assert.equal(read.status, 0, read.stderr);
    const parsedRead = JSON.parse(read.stdout) as { entries?: unknown[] };
    assert.ok(Array.isArray(parsedRead.entries));
  } finally {
    const stopped = runCli(["daemon", "stop"], env);
    assert.equal(stopped.status, 0, stopped.stderr);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli command aliases normalize to canonical commands", () => {
  const repoDir = path.resolve(__dirname, "..");
  const run = (args: string[]) =>
    spawnSync("node", ["-r", "ts-node/register", "src/cli.ts", ...args], {
      cwd: repoDir,
      encoding: "utf8",
    });

  // delivery -> deliver
  const deliveryHelp = run(["delivery", "--help"]);
  const deliverHelp = run(["deliver", "--help"]);
  assert.equal(deliveryHelp.status, 0, deliveryHelp.stderr);
  assert.equal(deliveryHelp.stdout, deliverHelp.stdout);

  // inbox get/entries/peek -> inbox read (all show inbox group help)
  const inboxHelp = run(["inbox", "--help"]);
  for (const alias of ["get", "entries", "peek"]) {
    const aliasHelp = run(["inbox", alias, "--help"]);
    assert.equal(aliasHelp.status, 0, aliasHelp.stderr);
    assert.equal(aliasHelp.stdout, inboxHelp.stdout);
  }

  // top-level entries -> inbox read
  const entriesHelp = run(["entries", "--help"]);
  assert.equal(entriesHelp.status, 0, entriesHelp.stderr);
  assert.equal(entriesHelp.stdout, inboxHelp.stdout);

  // top-level ack -> inbox ack
  const ackHelp = run(["ack", "--help"]);
  assert.equal(ackHelp.status, 0, ackHelp.stderr);
  assert.equal(ackHelp.stdout, inboxHelp.stdout);
});

test("cli did-you-mean suggests closest command for typos", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-dym-home-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%dym",
    CODEX_THREAD_ID: "thread-dym",
  };

  try {
    // Unknown top-level command close to "deliver"
    const deliverTypo = runCli(["deliv"], env);
    assert.equal(deliverTypo.status, 1);
    assert.match(deliverTypo.stderr, /Did you mean: deliver\?/);

    // Unknown subcommand close to "read"
    const readTypo = runCli(["inbox", "reed"], env);
    assert.equal(readTypo.status, 1);
    assert.match(readTypo.stderr, /Did you mean: inbox read\?/);
  } finally {
    const stopped = runCli(["daemon", "stop"], env);
    assert.equal(stopped.status, 0, stopped.stderr);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli subscription commands reject flag-like positionals instead of requesting them as ids", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-sub-id-home-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    AGENTINBOX_SOCKET: path.join(homeDir, "agentinbox.sock"),
    AGENTINBOX_DB_PATH: path.join(homeDir, "agentinbox.sqlite"),
    AGENTINBOX_NO_AUTOSTART: "1",
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%subid",
    CODEX_THREAD_ID: "thread-sub-id",
  };

  try {
    const removeTypo = runCli(
      ["subscription", "remove", "--agent-id", "agt_demo", "--subscription-id", "sub_aaaaaaaabbbb"],
      env,
    );
    assert.equal(removeTypo.status, 1);
    assert.match(removeTypo.stderr, /unexpected argument --agent-id/);
    assert.match(removeTypo.stderr, /agentinbox subscription remove <subscriptionId>/);

    const extraPositional = runCli(["subscription", "lag", "sub_aaaaaaaabbbb", "extra"], env);
    assert.equal(extraPositional.status, 1);
    assert.match(extraPositional.stderr, /usage: agentinbox subscription lag <subscriptionId>/);

    assert.deepEqual(fs.readdirSync(homeDir), [], "argument validation must not create daemon state");
  } finally {
    try {
      // If autostart regresses, stop the isolated daemon before removing its files.
      if (fs.readdirSync(homeDir).length > 0) {
        const stopped = runCli(["daemon", "stop"], env);
        assert.equal(stopped.status, 0, stopped.stderr);
      }
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  }
});

test("resolveServeConfig derives home, db, and socket defaults from AGENTINBOX_HOME", () => {
  const homeDir = path.join(os.tmpdir(), `agentinbox-home-${Date.now()}`);
  const config = resolveServeConfig({
    env: {
      ...process.env,
      AGENTINBOX_HOME: homeDir,
    },
  });

  assert.equal(config.homeDir, homeDir);
  assert.equal(config.dbPath, path.join(homeDir, "agentinbox.sqlite"));
  assert.deepEqual(config.transport, {
    kind: "socket",
    socketPath: path.join(homeDir, "agentinbox.sock"),
  });
});

test("resolveDaemonPaths derives pid and log files from AGENTINBOX_HOME", () => {
  const homeDir = path.join(os.tmpdir(), `agentinbox-daemon-home-${Date.now()}`);
  const paths = resolveDaemonPaths({
    ...process.env,
    AGENTINBOX_HOME: homeDir,
  });
  assert.deepEqual(paths, {
    pidPath: path.join(homeDir, "agentinbox.pid"),
    logPath: path.join(homeDir, "agentinbox.log"),
    metadataPath: path.join(homeDir, "agentinbox.daemon.json"),
  });
});

test("resolveClientTransport prefers the default socket and otherwise falls back to localhost tcp", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-client-home-"));
  try {
    const withoutSocket = resolveClientTransport({
      env: {
        ...process.env,
        AGENTINBOX_HOME: homeDir,
      },
    });
    assert.deepEqual(withoutSocket, {
      kind: "url",
      baseUrl: `http://127.0.0.1:${DEFAULT_AGENTINBOX_PORT}`,
      source: "fallback",
    });

    const socketPath = path.join(homeDir, "agentinbox.sock");
    fs.writeFileSync(socketPath, "");
    const withSocket = resolveClientTransport({
      env: {
        ...process.env,
        AGENTINBOX_HOME: homeDir,
      },
    });
    assert.deepEqual(withSocket, {
      kind: "socket",
      socketPath,
      source: "default",
    });
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("daemonStatus removes stale pid files", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-daemon-status-home-"));
  const pidPath = path.join(homeDir, "agentinbox.pid");
  fs.writeFileSync(pidPath, "999999\n", "utf8");
  try {
    const status = await daemonStatus({
      env: {
        ...process.env,
        AGENTINBOX_HOME: homeDir,
      },
    });
    assert.equal(status.running, false);
    assert.equal(status.pid, null);
    assert.equal(status.logLevel, null);
    assert.equal(fs.existsSync(pidPath), false);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli auto-starts the daemon for normal commands and daemon stop shuts it down", () => {
  const repoDir = path.resolve(__dirname, "..");
  const packageVersion = JSON.parse(fs.readFileSync(path.join(repoDir, "package.json"), "utf8")) as { version: string };
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-autostart-home-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
  };
  try {
    const status = spawnSync("node", ["-r", "ts-node/register", "src/cli.ts", "status"], {
      cwd: repoDir,
      env,
      encoding: "utf8",
      timeout: 25_000,
    });
    assert.equal(status.status, 0, status.stderr);
    const parsedStatus = JSON.parse(status.stdout) as { counts?: { agents?: number } };
    assert.equal(typeof parsedStatus.counts?.agents, "number");

    const daemonState = spawnSync("node", ["-r", "ts-node/register", "src/cli.ts", "daemon", "status"], {
      cwd: repoDir,
      env,
      encoding: "utf8",
      timeout: 25_000,
    });
    assert.equal(daemonState.status, 0, daemonState.stderr);
    const parsedDaemon = JSON.parse(daemonState.stdout) as {
      running: boolean;
      pid: number | null;
      logLevel: string | null;
      version: string | null;
      startedAt: string | null;
      command: string | null;
      nodeVersion: string | null;
      pidPath: string;
      logPath: string;
    };
    assert.equal(parsedDaemon.running, true);
    assert.ok(parsedDaemon.pid && parsedDaemon.pid > 0);
    assert.equal(parsedDaemon.logLevel, "info");
    assert.equal(parsedDaemon.version, packageVersion.version);
    assert.equal(typeof parsedDaemon.command, "string");
    assert.ok(parsedDaemon.command && parsedDaemon.command.includes("serve"));
    assert.equal(typeof parsedDaemon.startedAt, "string");
    assert.ok(parsedDaemon.startedAt && !Number.isNaN(Date.parse(parsedDaemon.startedAt)));
    assert.equal(typeof parsedDaemon.pidPath, "string");
    assert.equal(typeof parsedDaemon.logPath, "string");

    const stopped = spawnSync("node", ["-r", "ts-node/register", "src/cli.ts", "daemon", "stop"], {
      cwd: repoDir,
      env,
      encoding: "utf8",
      timeout: 25_000,
    });
    assert.equal(stopped.status, 0, stopped.stderr);
    const parsedStopped = JSON.parse(stopped.stdout) as { running: boolean };
    assert.equal(parsedStopped.running, false);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("daemon status surfaces the configured log level", () => {
  const repoDir = path.resolve(__dirname, "..");
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-daemon-log-level-home-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
  };
  try {
    const started = spawnSync("node", ["-r", "ts-node/register", "src/cli.ts", "daemon", "start", "--log-level", "debug"], {
      cwd: repoDir,
      env,
      encoding: "utf8",
      timeout: 25_000,
    });
    assert.equal(started.status, 0, started.stderr);

    const daemonState = spawnSync("node", ["-r", "ts-node/register", "src/cli.ts", "daemon", "status"], {
      cwd: repoDir,
      env,
      encoding: "utf8",
      timeout: 25_000,
    });
    assert.equal(daemonState.status, 0, daemonState.stderr);
    const parsedDaemon = JSON.parse(daemonState.stdout) as { running: boolean; logLevel: string | null };
    assert.equal(parsedDaemon.running, true);
    assert.equal(parsedDaemon.logLevel, "debug");

    const stopped = spawnSync("node", ["-r", "ts-node/register", "src/cli.ts", "daemon", "stop"], {
      cwd: repoDir,
      env,
      encoding: "utf8",
      timeout: 25_000,
    });
    assert.equal(stopped.status, 0, stopped.stderr);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("unix socket control plane replaces stale socket files and serves requests", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-socket-home-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  fs.writeFileSync(socketPath, "stale");

  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input));
  service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  try {
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      const client = new AgentInboxClient({
        kind: "socket",
        socketPath,
        source: "flag",
      });
      const health = await client.request<{ ok: boolean; version: string | null }>("/healthz", undefined, "GET");
      assert.equal(health.statusCode, 200);
      // The daemon self-reports its build version (#269); it is null when
      // the running build cannot determine its own version.
      if (health.data.version != null) {
        assert.equal(typeof health.data.version, "string");
      }
      assert.equal(health.data.ok, true);

      const openapi = await client.request<Record<string, unknown>>("/openapi.json", undefined, "GET");
      assert.equal(openapi.statusCode, 200);
      assert.equal(typeof openapi.data.openapi, "string");
      assert.ok(typeof openapi.data.paths === "object");
    } finally {
      await started.close();
    }
    assert.equal(fs.existsSync(socketPath), false);
  } finally {
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane validates sources/events occurredAt and deliveries/send request shape", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-http-schema-home-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");

  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input));
  service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  try {
    await adapters.start();
    await service.start();
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      const client = new AgentInboxClient({
        kind: "socket",
        socketPath,
        source: "flag",
      });
      const hostResponse = await client.request<{ hostId: string }>("/hosts", {
        hostType: "local_event",
        hostKey: "schema-validate-demo",
        config: {},
      });
      assert.equal(hostResponse.statusCode, 200);
      const sourceResponse = await client.request<{ sourceId: string }>("/sources", {
        hostId: hostResponse.data.hostId,
        streamKind: "events",
        streamKey: "schema-validate-demo",
        config: {},
      });
      assert.equal(sourceResponse.statusCode, 200);

      const invalidOccurredAt = await client.request<{ error: string }>(
        `/sources/${encodeURIComponent(sourceResponse.data.sourceId)}/events`,
        {
          sourceNativeId: "evt-schema-1",
          eventVariant: "message.created",
          occurredAt: "",
          metadata: {},
          rawPayload: {},
        },
      );
      assert.equal(invalidOccurredAt.statusCode, 400);
      assert.equal(typeof invalidOccurredAt.data.error, "string");

      const invalidDelivery = await client.request<{ error: string }>("/deliveries/send", {
        kind: "comment",
        payload: { body: "hello" },
      });
      assert.equal(invalidDelivery.statusCode, 400);
      assert.equal(typeof invalidDelivery.data.error, "string");

      const mismatchedSend = await client.request<{ error: string }>("/deliveries/send", {
        sourceId: sourceResponse.data.sourceId,
        provider: "github",
        surface: "issue_comment",
        targetRef: "holon-run/agentinbox#111",
        kind: "comment",
        payload: { text: "hello" },
      });
      assert.equal(mismatchedSend.statusCode, 400);
      assert.match(mismatchedSend.data.error, /deliver send is not supported/);

      const unsupportedFeishuSurface = await client.request<{ error: string }>("/deliveries/actions", {
        provider: "feishu",
        surface: "group_message",
        targetRef: "oc_chat",
      });
      assert.equal(unsupportedFeishuSurface.statusCode, 400);
      assert.match(unsupportedFeishuSurface.data.error, /unsupported delivery surface for feishu: group_message/);
      assert.match(unsupportedFeishuSurface.data.error, /Supported surfaces for feishu: message_reply, chat_message/);
      assert.match(unsupportedFeishuSurface.data.error, /agentinbox deliver actions --provider feishu --surface group_message --target oc_chat/);

      const unknownFeishuOperation = await client.request<{ error: string }>("/deliveries/invoke", {
        provider: "feishu",
        surface: "chat_message",
        targetRef: "oc_chat",
        operation: "send_group_message",
        input: {},
      });
      assert.equal(unknownFeishuOperation.statusCode, 400);
      assert.match(unknownFeishuOperation.data.error, /unsupported delivery operation for feishu\/chat_message: send_group_message/);
      assert.match(unknownFeishuOperation.data.error, /Available operations: send_text, send_post, send_file, send_file_from_path/);
      assert.match(unknownFeishuOperation.data.error, /agentinbox deliver actions --provider feishu --surface chat_message --target oc_chat/);
    } finally {
      await started.close();
    }
  } finally {
    await adapters.stop();
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane exposes delivery actions and invoke for remote modules", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-http-delivery-ops-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const moduleDir = path.join(homeDir, "source-modules");
  fs.mkdirSync(moduleDir, { recursive: true });
  fs.writeFileSync(
    path.join(moduleDir, "delivery-hook.mjs"),
    `export default {
  id: "demo.delivery-hook",
  validateConfig() {},
  buildManagedSourceSpec() {
    return {
      endpoint: "https://example.com",
      mode: "poll",
      poll_config: {
        interval_secs: 30,
        extract_items_pointer: "",
        checkpoint_strategy: { type: "item_key", item_key_pointer: "/id", seen_window: 32 }
      }
    };
  },
  mapRawEvent() {
    return null;
  },
  listDeliveryOperations() {
    return [{
      name: "ack_remote_event",
      title: "Ack Remote Event",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["body"],
        properties: { body: { type: "string" } }
      }
    }];
  },
  async invokeDeliveryOperation(input) {
    return { status: "sent", note: "invoked " + input.operation + " for " + input.handle.targetRef };
  }
};`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(moduleDir, "invoke-only-delivery-hook.mjs"),
    `export default {
  id: "demo.invoke-only-delivery-hook",
  validateConfig() {},
  buildManagedSourceSpec() {
    return {
      endpoint: "https://example.com",
      mode: "poll",
      poll_config: {
        interval_secs: 30,
        extract_items_pointer: "",
        checkpoint_strategy: { type: "item_key", item_key_pointer: "/id", seen_window: 32 }
      }
    };
  },
  mapRawEvent() {
    return null;
  },
  async invokeDeliveryOperation(input) {
    return { status: "sent", note: "invoke-only " + input.operation + " for " + input.handle.targetRef };
  }
};`,
    "utf8",
  );

  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input), {
    homeDir,
    remoteSourceClient: new FakeRemoteSourceClient(),
    githubCallClient: new FakeGithubCallClient(),
  });
  service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  try {
    await adapters.start();
    await service.start();
    const started = await startControlServer(server, { kind: "socket", socketPath });
    try {
      const client = new AgentInboxClient({ kind: "socket", socketPath, source: "flag" });
      const hostResponse = await client.request<{ hostId: string }>("/hosts", {
        hostType: "remote_source",
        hostKey: "demo-delivery",
        config: {},
      });
      assert.equal(hostResponse.statusCode, 200);
      const sourceResponse = await client.request<{ sourceId: string }>("/sources", {
        hostId: hostResponse.data.hostId,
        streamKind: "default",
        streamKey: "demo-delivery",
        config: {
          modulePath: "delivery-hook.mjs",
          moduleConfig: {},
        },
      });
      assert.equal(sourceResponse.statusCode, 200);

      const actions = await client.request<{ operations: Array<{ name: string }> }>("/deliveries/actions", {
        sourceId: sourceResponse.data.sourceId,
        provider: "demo",
        surface: "ticket",
        targetRef: "ticket:42",
      });
      assert.equal(actions.statusCode, 200);
      assert.deepEqual(actions.data.operations.map((operation) => operation.name), ["ack_remote_event"]);

      const invoke = await client.request<{ status: string; note: string; operation: string }>("/deliveries/invoke", {
        sourceId: sourceResponse.data.sourceId,
        provider: "demo",
        surface: "ticket",
        targetRef: "ticket:42",
        operation: "ack_remote_event",
        input: { body: "acked" },
      });
      assert.equal(invoke.statusCode, 200);
      assert.equal(invoke.data.status, "sent");
      assert.equal(invoke.data.operation, "ack_remote_event");
      assert.match(invoke.data.note, /invoked ack_remote_event/);

      const invokeOnlyHost = await client.request<{ hostId: string }>("/hosts", {
        hostType: "remote_source",
        hostKey: "demo-invoke-only-delivery",
        config: {},
      });
      assert.equal(invokeOnlyHost.statusCode, 200);
      const invokeOnlySource = await client.request<{ sourceId: string }>("/sources", {
        hostId: invokeOnlyHost.data.hostId,
        streamKind: "default",
        streamKey: "demo-invoke-only-delivery",
        config: {
          modulePath: "invoke-only-delivery-hook.mjs",
          moduleConfig: {},
        },
      });
      assert.equal(invokeOnlySource.statusCode, 200);

      const invokeOnlyActions = await client.request<{ error: string }>("/deliveries/actions", {
        sourceId: invokeOnlySource.data.sourceId,
        provider: "demo",
        surface: "ticket",
        targetRef: "ticket:43",
      });
      assert.equal(invokeOnlyActions.statusCode, 400);
      assert.match(invokeOnlyActions.data.error, /delivery operations are not supported/);

      const invokeOnlyResult = await client.request<{ status: string; note: string; operation: string }>("/deliveries/invoke", {
        sourceId: invokeOnlySource.data.sourceId,
        provider: "demo",
        surface: "ticket",
        targetRef: "ticket:43",
        operation: "custom_dynamic_operation",
        input: { body: "acked" },
      });
      assert.equal(invokeOnlyResult.statusCode, 200);
      assert.equal(invokeOnlyResult.data.status, "sent");
      assert.equal(invokeOnlyResult.data.operation, "custom_dynamic_operation");
      assert.match(invokeOnlyResult.data.note, /invoke-only custom_dynamic_operation/);
    } finally {
      await started.close();
    }
  } finally {
    await adapters.stop();
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane GET /agents can include activation target summaries", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-http-agents-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");

  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input));
  service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  try {
    await adapters.start();
    await service.start();
    const started = await startControlServer(server, { kind: "socket", socketPath });
    try {
      const client = new AgentInboxClient({ kind: "socket", socketPath, source: "flag" });
      const agentResponse = await client.request<{
        agent: { agentId: string };
      }>("/agents", {
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "thread-http-list",
        tmuxPaneId: "%777",
      });
      assert.equal(agentResponse.statusCode, 200);
      const agentId = agentResponse.data.agent.agentId;

      const targetResponse = await client.request<{ targetId: string }>(`/agents/${encodeURIComponent(agentId)}/targets`, {
        kind: "webhook",
        url: "http://127.0.0.1:9999/webhook",
      });
      assert.equal(targetResponse.statusCode, 200);

      const agentsResponse = await client.request<{
        agents: Array<{
          agent: { agentId: string };
          activationTargets: Array<Record<string, unknown>>;
        }>;
      }>("/agents?include_targets=true", undefined, "GET");
      assert.equal(agentsResponse.statusCode, 200);
      const listed = agentsResponse.data.agents[0];
      assert.ok(listed);
      assert.equal(listed.agent.agentId, agentId);
      assert.equal(Array.isArray(listed.activationTargets), true);
      assert.deepEqual(listed.activationTargets[0], {
        targetId: listed.activationTargets[0]?.targetId,
        kind: "terminal",
        status: "active",
        backend: "tmux",
        tmuxPaneId: "%777",
        tty: null,
        termProgram: null,
        itermSessionId: null,
        runtimeKind: "codex",
        runtimeSessionId: "thread-http-list",
        runtimePid: null,
      });
      assert.equal(listed.activationTargets[1]?.kind, "webhook");
      assert.equal(listed.activationTargets[1]?.status, "active");
      assert.equal("url" in (listed.activationTargets[1] ?? {}), false);
    } finally {
      await started.close();
    }
  } finally {
    await adapters.stop();
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane list endpoints apply limit server-side", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-http-limit-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");

  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input));
  service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  try {
    await adapters.start();
    await service.start();
    const started = await startControlServer(server, { kind: "socket", socketPath });
    try {
      const futureAtA = new Date(Date.now() + 60_000).toISOString();
      const futureAtB = new Date(Date.now() + 120_000).toISOString();
      const client = new AgentInboxClient({ kind: "socket", socketPath, source: "flag" });

      const hostA = await client.request<{ hostId: string }>("/hosts", {
        hostType: "local_event",
        hostKey: "limit-host-a",
      });
      const hostB = await client.request<{ hostId: string }>("/hosts", {
        hostType: "local_event",
        hostKey: "limit-host-b",
      });
      assert.equal(hostA.statusCode, 200);
      assert.equal(hostB.statusCode, 200);

      const sourceA = await client.request<{ sourceId: string }>("/sources", {
        hostId: hostA.data.hostId,
        streamKind: "events",
        streamKey: "limit-source-a",
        config: {},
      });
      const sourceB = await client.request<{ sourceId: string }>("/sources", {
        hostId: hostB.data.hostId,
        streamKind: "events",
        streamKey: "limit-source-b",
        config: {},
      });
      assert.equal(sourceA.statusCode, 200);
      assert.equal(sourceB.statusCode, 200);

      const agentA = await client.request<{ agent: { agentId: string } }>("/agents", {
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "thread-http-limit-a",
        tmuxPaneId: "%881",
      });
      const agentB = await client.request<{ agent: { agentId: string } }>("/agents", {
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "thread-http-limit-b",
        tmuxPaneId: "%882",
      });
      assert.equal(agentA.statusCode, 200);
      assert.equal(agentB.statusCode, 200);

      const agentAId = agentA.data.agent.agentId;
      const agentBId = agentB.data.agent.agentId;

      await client.request(`/agents/${encodeURIComponent(agentAId)}/targets`, {
        kind: "webhook",
        url: "http://127.0.0.1:9901/a",
      });
      await client.request(`/agents/${encodeURIComponent(agentAId)}/targets`, {
        kind: "webhook",
        url: "http://127.0.0.1:9901/b",
      });

      await client.request("/timers", {
        agentId: agentAId,
        at: futureAtA,
        message: "timer a",
      });
      await client.request("/timers", {
        agentId: agentAId,
        at: futureAtB,
        message: "timer b",
      });

      const subA = await client.request<{ subscriptions: Array<{ subscriptionId: string }> }>("/subscriptions", {
        agentId: agentAId,
        sourceId: sourceA.data.sourceId,
        filter: {},
      });
      const subB = await client.request<{ subscriptions: Array<{ subscriptionId: string }> }>("/subscriptions", {
        agentId: agentAId,
        sourceId: sourceB.data.sourceId,
        filter: {},
      });
      assert.equal(subA.statusCode, 200);
      assert.equal(subB.statusCode, 200);

      await client.request(`/agents/${encodeURIComponent(agentBId)}/inbox/items`, { message: "one" });
      await client.request(`/agents/${encodeURIComponent(agentBId)}/inbox/items`, { message: "two" });

      const hosts = await client.request<{ hosts: Array<{ hostId: string }> }>("/hosts?limit=1", undefined, "GET");
      const streams = await client.request<{ streams: Array<{ sourceId: string }> }>("/streams?limit=1", undefined, "GET");
      const sources = await client.request<{ sources: Array<{ sourceId: string }> }>("/sources?limit=1", undefined, "GET");
      const agents = await client.request<{ agents: Array<{ agent: { agentId: string } }> }>("/agents?include_targets=true&limit=1", undefined, "GET");
      const targets = await client.request<{ targets: Array<{ targetId: string }> }>(
        `/agents/${encodeURIComponent(agentAId)}/targets?limit=1`,
        undefined,
        "GET",
      );
      const timers = await client.request<{ timers: Array<{ scheduleId: string }> }>(
        `/timers?agent_id=${encodeURIComponent(agentAId)}&limit=1`,
        undefined,
        "GET",
      );
      const subs = await client.request<{ subscriptions: Array<{ subscriptionId: string }> }>(
        `/subscriptions?agent_id=${encodeURIComponent(agentAId)}&limit=1`,
        undefined,
        "GET",
      );
      const inboxes = await client.request<{ agents: Array<{ agentId?: string; agent?: { agentId: string } }> }>("/agents?limit=1", undefined, "GET");
      const entries = await client.request<{ entries: Array<{ entryId: string }> }>(
        `/agents/${encodeURIComponent(agentBId)}/inbox/entries?include_acked=true&limit=1`,
        undefined,
        "GET",
      );

      assert.equal(hosts.statusCode, 200);
      assert.equal(hosts.data.hosts.length, 1);
      assert.equal(streams.statusCode, 200);
      assert.equal(streams.data.streams.length, 1);
      assert.equal(sources.statusCode, 200);
      assert.equal(sources.data.sources.length, 1);
      assert.equal(agents.statusCode, 200);
      assert.equal(agents.data.agents.length, 1);
      assert.equal(targets.statusCode, 200);
      assert.equal(targets.data.targets.length, 1);
      assert.equal(timers.statusCode, 200);
      assert.equal(timers.data.timers.length, 1);
      assert.equal(subs.statusCode, 200);
      assert.equal(subs.data.subscriptions.length, 1);
      assert.equal(inboxes.statusCode, 200);
      assert.equal(inboxes.data.agents.length, 1);
      assert.equal(entries.statusCode, 200);
      assert.equal(entries.data.entries.length, 1);

      const limitedAfter = await client.request<{ entries: Array<{ entryId: string }> }>(
        `/agents/${encodeURIComponent(agentBId)}/inbox/entries?include_acked=true&after_entry_id=${encodeURIComponent(entries.data.entries[0]!.entryId)}&limit=1`,
        undefined,
        "GET",
      );
      assert.equal(limitedAfter.statusCode, 200);
      assert.equal(limitedAfter.data.entries.length, 1);
    } finally {
      await started.close();
    }
  } finally {
    await adapters.stop();
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane source views surface backend managed runtime state", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-http-source-runtime-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const fake = new FakeRemoteSourceClient();
  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input), {
    homeDir,
    remoteSourceClient: fake,
  });
  service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  try {
    const source = await service.registerSource({
      sourceType: "github_repo",
      sourceKey: "holon-run/agentinbox",
      config: { owner: "holon-run", repo: "agentinbox", uxcAuth: "github-default" },
    });

    await adapters.start();
    await service.start();
    fake.setManagedStatus("agentinbox", "github_repo:holon-run/agentinbox", {
      status: "starting",
      lastError: "warming up",
      updatedAtUnix: 1713139200,
      startedAtUnix: 1713139100,
    });
    const started = await startControlServer(server, { kind: "socket", socketPath });
    try {
      const client = new AgentInboxClient({ kind: "socket", socketPath, source: "flag" });
      const listed = await client.request<{
        sources: Array<{
          sourceId: string;
          status: string;
          runtime?: {
            backend: string;
            observation: string;
            namespace: string;
            sourceKey: string;
            status: string;
            runId: string;
            streamId: string;
            lastError: string | null;
            updatedAt: string | null;
          } | null;
        }>;
      }>("/sources", undefined, "GET");
      assert.equal(listed.statusCode, 200);
      const listedSource = listed.data.sources.find((entry) => entry.sourceId === source.sourceId);
      assert.ok(listedSource);
      assert.equal(listedSource?.status, "active");
      assert.equal(listedSource?.runtime?.backend, "uxc");
      assert.equal(listedSource?.runtime?.observation, "live");
      assert.equal(listedSource?.runtime?.namespace, "agentinbox");
      assert.equal(listedSource?.runtime?.sourceKey, "github_repo:holon-run/agentinbox");
      assert.equal(listedSource?.runtime?.status, "starting");
      assert.equal(listedSource?.runtime?.runId, "run:github_repo:holon-run/agentinbox");
      assert.equal(listedSource?.runtime?.streamId, "stream:github_repo:holon-run/agentinbox");
      assert.equal(listedSource?.runtime?.lastError, "warming up");
      assert.equal(listedSource?.runtime?.updatedAt, "2024-04-15T00:00:00.000Z");

      const details = await client.request<{
        source: { sourceId: string; status: string };
        runtime?: {
          backend: string;
          observation: string;
          namespace: string;
          sourceKey: string;
          status: string;
          runId: string;
          streamId: string;
          lastError: string | null;
          updatedAt: string | null;
        } | null;
      }>(`/sources/${encodeURIComponent(source.sourceId)}`, undefined, "GET");
      assert.equal(details.statusCode, 200);
      assert.equal(details.data.source.sourceId, source.sourceId);
      assert.equal(details.data.source.status, "active");
      assert.equal(details.data.runtime?.backend, "uxc");
      assert.equal(details.data.runtime?.observation, "live");
      assert.equal(details.data.runtime?.namespace, "agentinbox");
      assert.equal(details.data.runtime?.sourceKey, "github_repo:holon-run/agentinbox");
      assert.equal(details.data.runtime?.status, "starting");
      assert.equal(details.data.runtime?.runId, "run:github_repo:holon-run/agentinbox");
      assert.equal(details.data.runtime?.streamId, "stream:github_repo:holon-run/agentinbox");
      assert.equal(details.data.runtime?.lastError, "warming up");
      assert.equal(details.data.runtime?.updatedAt, "2024-04-15T00:00:00.000Z");

      const status = await client.request<{
        diagnostics: {
          database: { quickCheck: string; journalMode: string; foreignKeys: boolean };
          sources: { total: number; active: number; paused: number; error: number };
          activationDispatch: { total: number; dirty: number; notified: number; pendingNewItems: number; deferredAttempts: number };
        };
        sources: Array<{
          sourceId: string;
          runtime?: {
            backend: string;
            observation: string;
            namespace: string;
            sourceKey: string;
            status: string;
            runId: string;
            streamId: string;
            lastError: string | null;
            updatedAt: string | null;
          } | null;
        }>;
      }>("/status", undefined, "GET");
      assert.equal(status.statusCode, 200);
      assert.equal(status.data.diagnostics.database.quickCheck, "ok");
      assert.equal(typeof status.data.diagnostics.database.journalMode, "string");
      assert.equal(status.data.diagnostics.database.foreignKeys, true);
      assert.equal(status.data.diagnostics.sources.total >= 1, true);
      assert.equal(status.data.diagnostics.activationDispatch.pendingNewItems, 0);
      const statusSource = status.data.sources.find((entry) => entry.sourceId === source.sourceId);
      assert.ok(statusSource);
      assert.equal(statusSource?.runtime?.backend, "uxc");
      assert.equal(statusSource?.runtime?.observation, "live");
      assert.equal(statusSource?.runtime?.namespace, "agentinbox");
      assert.equal(statusSource?.runtime?.sourceKey, "github_repo:holon-run/agentinbox");
      assert.equal(statusSource?.runtime?.status, "starting");
      assert.equal(statusSource?.runtime?.runId, "run:github_repo:holon-run/agentinbox");
      assert.equal(statusSource?.runtime?.streamId, "stream:github_repo:holon-run/agentinbox");
      assert.equal(statusSource?.runtime?.lastError, "warming up");
      assert.equal(statusSource?.runtime?.updatedAt, "2024-04-15T00:00:00.000Z");
    } finally {
      await started.close();
    }
  } finally {
    await adapters.stop();
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane pause and resume endpoints update source lifecycle", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-http-pause-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const fake = new FakeRemoteSourceClient();
  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input), {
    homeDir,
    remoteSourceClient: fake,
  });
  service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  const moduleDir = path.join(homeDir, "source-modules");
  fs.mkdirSync(moduleDir, { recursive: true });
  fs.writeFileSync(
    path.join(moduleDir, "demo-pause.mjs"),
    `export default {
  id: "demo.pause",
  validateConfig() {},
  buildManagedSourceSpec() {
    return {
      endpoint: "https://example.com",
      mode: "poll",
      poll_config: {
        interval_secs: 30,
        extract_items_pointer: "",
        checkpoint_strategy: { type: "item_key", item_key_pointer: "/id", seen_window: 32 }
      }
    };
  },
  mapRawEvent(raw) {
    if (!raw.id) return null;
    return { sourceNativeId: "demo:" + raw.id, eventVariant: "demo.event", metadata: {}, rawPayload: raw };
  }
};`,
    "utf8",
  );

  try {
    await adapters.start();
    await service.start();
    const started = await startControlServer(server, { kind: "socket", socketPath });
    try {
      const client = new AgentInboxClient({ kind: "socket", socketPath, source: "flag" });
      const hostResponse = await client.request<{ hostId: string }>("/hosts", {
        hostType: "remote_source",
        hostKey: "pause-http-key",
        config: {},
      });
      assert.equal(hostResponse.statusCode, 200);
      const sourceResponse = await client.request<{ sourceId: string }>("/sources", {
        hostId: hostResponse.data.hostId,
        streamKind: "default",
        streamKey: "pause-http-key",
        config: {
          modulePath: "demo-pause.mjs",
          moduleConfig: {},
        },
      });
      assert.equal(sourceResponse.statusCode, 200);
      const sourceId = sourceResponse.data.sourceId;

      const paused = await client.request<{ paused: boolean; source: { status: string } }>(
        `/sources/${encodeURIComponent(sourceId)}/pause`,
        {},
      );
      assert.equal(paused.statusCode, 200);
      assert.equal(paused.data.paused, true);
      assert.equal(paused.data.source.status, "paused");
      assert.deepEqual(fake.stoppedSources, [{
        namespace: "agentinbox",
        sourceKey: "remote_source:pause-http-key",
      }]);

      const resumed = await client.request<{ resumed: boolean; source: { status: string } }>(
        `/sources/${encodeURIComponent(sourceId)}/resume`,
        {},
      );
      assert.equal(resumed.statusCode, 200);
      assert.equal(resumed.data.resumed, true);
      assert.equal(resumed.data.source.status, "active");
      assert.equal(fake.ensuredSources.length, 2);
    } finally {
      await started.close();
    }
  } finally {
    await adapters.stop();
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane can update source config while preserving source identity", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-http-source-update-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");

  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input));
  service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  try {
    await adapters.start();
    await service.start();
    const started = await startControlServer(server, { kind: "socket", socketPath });
    try {
      const client = new AgentInboxClient({ kind: "socket", socketPath, source: "flag" });
      const hostResponse = await client.request<{ hostId: string }>("/hosts", {
        hostType: "local_event",
        hostKey: "http-update-demo",
        config: {},
      });
      assert.equal(hostResponse.statusCode, 200);
      const sourceResponse = await client.request<{ sourceId: string }>("/sources", {
        hostId: hostResponse.data.hostId,
        streamKind: "events",
        streamKey: "http-update-demo",
        configRef: "config://before",
        config: {
          channel: "engineering",
        },
      });
      assert.equal(sourceResponse.statusCode, 200);
      const sourceId = sourceResponse.data.sourceId;

      const updated = await client.request<{ updated: boolean; source: { sourceId: string; configRef: string; config: { channel: string } } }>(
        `/sources/${encodeURIComponent(sourceId)}`,
        {
          configRef: "config://after",
          config: {
            channel: "infra",
          },
        },
        "PATCH",
      );
      assert.equal(updated.statusCode, 200);
      assert.equal(updated.data.updated, true);
      assert.equal(updated.data.source.sourceId, sourceId);
      assert.equal(updated.data.source.configRef, "config://after");
      assert.deepEqual(updated.data.source.config, { channel: "infra" });

      const cleared = await client.request<{ updated: boolean; source: { configRef: string | null } }>(
        `/sources/${encodeURIComponent(sourceId)}`,
        {
          configRef: null,
        },
        "PATCH",
      );
      assert.equal(cleared.statusCode, 200);
      assert.equal(cleared.data.updated, true);
      assert.equal(cleared.data.source.configRef, null);
    } finally {
      await started.close();
    }
  } finally {
    await adapters.stop();
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli resolves current agent, auto-registers session workflows, and warns on cross-session targets", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-current-"));
  const envBase = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
  };
  const envCurrent = {
    ...envBase,
    TMUX_PANE: "%901",
    CODEX_THREAD_ID: "thread-current",
  };
  const envOther = {
    ...envBase,
    TMUX_PANE: "%902",
    CODEX_THREAD_ID: "thread-other",
  };

  try {
    const source = addCliSource(envBase, "local_event", "cli-current-demo", "events", "cli-current-demo");

    const subscribeCurrent = runCli(["subscription", "add", source.sourceId], envCurrent);
    assert.equal(subscribeCurrent.status, 0, subscribeCurrent.stderr);
    const subscribed = JSON.parse(subscribeCurrent.stdout) as {
      agentId: string;
      autoRegistered?: boolean;
    };
    assert.equal(subscribed.autoRegistered, true);

    const current = runCli(["agent", "current"], envCurrent);
    assert.equal(current.status, 0, current.stderr);
    const currentAgent = JSON.parse(current.stdout) as { agentId: string };
    assert.equal(currentAgent.agentId, subscribed.agentId);

    const otherRegister = runCli(["agent", "register", "--agent-id", "agent-other"], envOther);
    assert.equal(otherRegister.status, 0, otherRegister.stderr);

    const crossSessionRead = runCli(["inbox", "read", "--agent-id", "agent-other"], envCurrent);
    assert.equal(crossSessionRead.status, 0, crossSessionRead.stderr);
    const readResult = JSON.parse(crossSessionRead.stdout) as {
      agentId: string;
      warnings?: Array<{ code: string; currentAgentId: string; requestedAgentId: string }>;
    };
    assert.equal(readResult.agentId, "agent-other");
    assert.deepEqual(readResult.warnings, [{
      code: "cross_session_agent",
      message: "Requested agent does not match the current terminal session.",
      currentAgentId: subscribed.agentId,
      requestedAgentId: "agent-other",
    }]);

    const oldSyntax = runCli(["subscription", "add", "agent-other", source.sourceId], envCurrent);
    assert.notEqual(oldSyntax.status, 0);
    assert.match(oldSyntax.stderr, /usage: agentinbox subscription add <sourceId> \[--agent-id ID]/);
  } finally {
    void runCli(["daemon", "stop"], envBase);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli agent current explains how to inspect and rebind when no current agent exists", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-current-missing-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%9010",
    CODEX_THREAD_ID: "thread-current-missing",
  };

  try {
    const current = runCli(["agent", "current"], env);
    assert.notEqual(current.status, 0);
    assert.match(current.stderr, /run `agentinbox agent list` to inspect offline agents/);
    assert.match(current.stderr, /agentinbox agent register --force-rebind --agent-id <agentId>/);
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli agent register accepts min-unacked-items", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "aix-cli-pol-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%903",
    CODEX_THREAD_ID: "thread-cli-policy",
  };

  try {
    const register = runCli(["agent", "register", "--notify-lease-ms", "200", "--min-unacked-items", "3"], env);
    assert.equal(register.status, 0, register.stderr);
    const payload = JSON.parse(register.stdout) as {
      agent: { agentId: string };
      terminalTarget: { notifyLeaseMs: number; minUnackedItems: number | null };
    };
    assert.equal(payload.terminalTarget.notifyLeaseMs, 200);
    assert.equal(payload.terminalTarget.minUnackedItems, 3);
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli agent register supports webhook-only registration without terminal context", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "aix-cli-webhook-reg-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "",
    CODEX_THREAD_ID: "",
  };

  try {
    const register = runCli([
      "agent",
      "register",
      "--agent-id",
      "agent-cli-webhook",
      "--webhook-url",
      "http://127.0.0.1:9999/activate",
      "--webhook-activation-mode",
      "activation_with_items",
      "--webhook-notify-lease-ms",
      "240",
      "--webhook-min-unacked-items",
      "2",
    ], env);
    assert.equal(register.status, 0, register.stderr);
    const payload = JSON.parse(register.stdout) as {
      agent: { agentId: string };
      terminalTarget: null;
      webhookTarget: { url: string; mode: string; notifyLeaseMs: number; minUnackedItems: number | null };
      activationChannel: string | null;
    };
    assert.equal(payload.agent.agentId, "agent-cli-webhook");
    assert.equal(payload.terminalTarget, null);
    assert.equal(payload.webhookTarget.url, "http://127.0.0.1:9999/activate");
    assert.equal(payload.webhookTarget.mode, "activation_with_items");
    assert.equal(payload.webhookTarget.notifyLeaseMs, 240);
    assert.equal(payload.webhookTarget.minUnackedItems, 2);
    assert.equal(payload.activationChannel, "webhook");
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli agent register preserves Holon runtime kind when explicit webhook url is used", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "aix-cli-holon-webhook-reg-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    AGENTINBOX_TEST_ALLOW_HOLON_ENV: "1",
    HOLON_RUNTIME: "1",
    HOLON_AGENT_ID: "agent-cli-holon-webhook",
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "",
    CODEX_THREAD_ID: "",
  };

  try {
    const register = runCli([
      "agent",
      "register",
      "--webhook-url",
      "http://127.0.0.1:9999/activate",
    ], env);
    assert.equal(register.status, 0, register.stderr);
    const payload = JSON.parse(register.stdout) as {
      agent: { agentId: string; runtimeKind: string };
      terminalTarget: null;
      webhookTarget: { url: string };
      activationChannel: string | null;
    };
    assert.equal(payload.agent.agentId, "agent-cli-holon-webhook");
    assert.equal(payload.agent.runtimeKind, "holon");
    assert.equal(payload.terminalTarget, null);
    assert.equal(payload.webhookTarget.url, "http://127.0.0.1:9999/activate");
    assert.equal(payload.activationChannel, "webhook");

    const show = runCli([
      "agent",
      "show",
      "agent-cli-holon-webhook",
    ], env);
    assert.equal(show.status, 0, show.stderr);
    const shown = JSON.parse(show.stdout) as { agent: { runtimeKind: string } };
    assert.equal(shown.agent.runtimeKind, "holon");
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli agent target add webhook treats --url as target URL, not daemon URL", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "aix-cli-webhook-target-url-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%904",
    CODEX_THREAD_ID: "thread-cli-webhook-target-url",
  };

  try {
    const register = runCli(["agent", "register", "--agent-id", "agent-cli-webhook-target"], env);
    assert.equal(register.status, 0, register.stderr);

    const addTarget = runCli([
      "agent",
      "target",
      "add",
      "webhook",
      "agent-cli-webhook-target",
      "--url",
      "http://127.0.0.1:9999/activate",
      "--activation-mode",
      "activation_with_items",
      "--url",
      "http://127.0.0.1:9998/duplicate",
    ], env);
    assert.equal(addTarget.status, 0, addTarget.stderr);
    const payload = JSON.parse(addTarget.stdout) as { kind: string; url: string; mode: string };
    assert.equal(payload.kind, "webhook");
    assert.equal(payload.url, "http://127.0.0.1:9999/activate");
    assert.equal(payload.mode, "activation_with_items");

    const list = runCli(["agent", "target", "list", "agent-cli-webhook-target"], env);
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /127\.0\.0\.1:9999\/activate/);
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli agent register requires --agent-id when --webhook-url is used", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "aix-cli-webhook-agent-id-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "",
    CODEX_THREAD_ID: "",
  };

  try {
    const register = runCli([
      "agent",
      "register",
      "--webhook-url",
      "http://127.0.0.1:9999/activate",
    ], env);
    assert.notEqual(register.status, 0);
    assert.match(register.stderr, /usage: agentinbox agent register --agent-id ID --webhook-url URL/);
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli agent target update webhook", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "aix-cli-webhook-target-update-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%905",
    CODEX_THREAD_ID: "thread-cli-webhook-target-update",
  };

  try {
    const register = runCli(["agent", "register", "--agent-id", "agent-cli-webhook-update"], env);
    assert.equal(register.status, 0, register.stderr);

    const addTarget = runCli([
      "agent",
      "target",
      "add",
      "webhook",
      "agent-cli-webhook-update",
      "--url",
      "http://127.0.0.1:9999/activate",
      "--activation-mode",
      "activation_with_items",
      "--notify-lease-ms",
      "100",
    ], env);
    assert.equal(addTarget.status, 0, addTarget.stderr);
    const target = JSON.parse(addTarget.stdout) as { targetId: string; url: string; mode: string };
    assert.equal(target.url, "http://127.0.0.1:9999/activate");

    // Update URL
    const update = runCli([
      "agent",
      "target",
      "update",
      "agent-cli-webhook-update",
      target.targetId,
      "--url",
      "http://127.0.0.1:8888/updated",
    ], env);
    assert.equal(update.status, 0, update.stderr);
    const updated = JSON.parse(update.stdout) as { url: string; mode: string; notifyLeaseMs: number };
    assert.equal(updated.url, "http://127.0.0.1:8888/updated");
    assert.equal(updated.mode, "activation_with_items"); // unchanged
    assert.equal(updated.notifyLeaseMs, 100); // unchanged

    // Update mode
    const update2 = runCli([
      "agent",
      "target",
      "update",
      "agent-cli-webhook-update",
      target.targetId,
      "--activation-mode",
      "activation_only",
    ], env);
    assert.equal(update2.status, 0, update2.stderr);
    const updated2 = JSON.parse(update2.stdout) as { mode: string; url: string };
    assert.equal(updated2.mode, "activation_only");
    assert.equal(updated2.url, "http://127.0.0.1:8888/updated"); // unchanged

    // Verify list reflects update
    const list = runCli(["agent", "target", "list", "agent-cli-webhook-update"], env);
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /8888\/updated/);

    // Usage error when no params
    const noArgs = runCli(["agent", "target", "update"], env);
    assert.notEqual(noArgs.status, 0);
    assert.match(noArgs.stderr, /usage: agentinbox agent target update/);

    // Error for non-existent target
    const badTarget = runCli(["agent", "target", "update", "agent-cli-webhook-update", "nonexistent", "--url", "http://127.0.0.1:9999/nope"], env);
    assert.notEqual(badTarget.status, 0);
    assert.match(badTarget.stderr, /unknown activation target/);
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli source schema resolves source ids to instance schema", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-source-schema-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%936",
    CODEX_THREAD_ID: "thread-source-schema",
  };

  try {
    const source = addCliSource(env, "local_event", "cli-source-schema-demo", "events", "cli-source-schema-demo");

    const schema = runCli(["source", "schema", source.sourceId], env);
    assert.equal(schema.status, 0, schema.stderr);
    const payload = JSON.parse(schema.stdout) as {
      sourceId: string;
      sourceType: string;
      hostType: string;
      sourceKind: string;
      implementationId: string;
    };
    assert.equal(payload.sourceId, source.sourceId);
    assert.equal(payload.sourceType, "local_event");
    assert.equal(payload.hostType, "local_event");
    assert.equal(payload.sourceKind, "local_event");
    assert.equal(payload.implementationId, "builtin.local_event");
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli stream schema preview resolves remote module-backed schemas before registration", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-schema-preview-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%937",
    CODEX_THREAD_ID: "thread-source-schema-preview",
  };

  try {
    const moduleDir = path.join(homeDir, "source-modules");
    fs.mkdirSync(moduleDir, { recursive: true });
    fs.writeFileSync(
      path.join(moduleDir, "preview.mjs"),
      `export default {
  id: "demo.preview",
  validateConfig(source) {
    if (!source.config.token) throw new Error("preview token required");
  },
  buildManagedSourceSpec() {
    return {
      endpoint: "https://example.com",
      mode: "poll",
      poll_config: {
        interval_secs: 30,
        extract_items_pointer: "",
        checkpoint_strategy: { type: "item_key", item_key_pointer: "/id", seen_window: 32 }
      }
    };
  },
  mapRawEvent() { return null; },
  describeCapabilities() {
    return {
      sourceKind: "remote:demo.preview",
      metadataFields: [{ name: "ticketId", type: "string", description: "Ticket id." }]
    };
  }
};`,
      "utf8",
    );

    const schema = runCli([
      "stream",
      "schema",
      "preview",
      "remote:demo.preview",
      "--config-json",
      "{\"modulePath\":\"preview.mjs\",\"moduleConfig\":{\"token\":\"demo-token\"}}",
    ], env);
    assert.equal(schema.status, 0, schema.stderr);
    const payload = JSON.parse(schema.stdout) as {
      sourceType: string;
      hostType: string;
      sourceKind: string;
      implementationId: string;
      metadataFields: Array<{ name: string }>;
    };
    assert.equal(payload.sourceType, "remote_source");
    assert.equal(payload.hostType, "remote_source");
    assert.equal(payload.sourceKind, "remote:demo.preview");
    assert.equal(payload.implementationId, "demo.preview");
    assert.deepEqual(payload.metadataFields, [{ name: "ticketId", type: "string", description: "Ticket id." }]);
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli follow supports repeated --arg values and returns ensured sources", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-follow-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%937-follow",
    CODEX_THREAD_ID: "thread-follow-cli",
  };

  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input), {
    homeDir,
    remoteSourceClient: new FakeRemoteSourceClient(),
    githubCallClient: new FakeGithubCallClient(),
  });
  service = new AgentInboxService(store, adapters);
  const server = createServer(service);

  try {
    await adapters.start();
    await service.start();
    const started = await startControlServer(server, { kind: "socket", socketPath });
    const followed = await runCliAsync([
      "follow",
      "github",
      "pr",
      "--arg", "owner=holon-run",
      "--arg", "repo=agentinbox",
      "--arg", "number=93",
      "--arg", "withCi=true",
    ], env);
    try {
      assert.equal(followed.status, 0, followed.stderr);
      const payload = JSON.parse(followed.stdout) as {
        templateId: string;
        autoRegistered?: boolean;
        sources: Array<{ created: boolean }>;
        subscriptions: Array<{ created: boolean }>;
      };
      assert.equal(payload.templateId, "github.pr");
      assert.equal(payload.autoRegistered, true);
      assert.deepEqual(payload.sources.map((source) => source.created), [true, true]);
      assert.deepEqual(payload.subscriptions.map((subscription) => subscription.created), [true, true]);
    } finally {
      await started.close();
    }
  } finally {
    await adapters.stop();
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli inbox read rejects unsupported flags like --ack", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-read-flags-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%941",
    CODEX_THREAD_ID: "thread-read-flags",
  };

  try {
    const read = runCli(["inbox", "read", "--ack"], env);
    assert.notEqual(read.status, 0);
    assert.match(
      read.stderr,
      /usage: agentinbox inbox read \[<entryId> \[--agent-id ID] \[--max-bytes N] \[--no-fetch] \[--cursor TOKEN] \[--full] \| --agent-id ID \[--after-entry ID] \[--include-acked] \[--limit N] \[--full]]/,
    );
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli inbox read defaults to compact output and --full restores complete fields", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-compact-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%7421",
    CODEX_THREAD_ID: "thread-compact",
  };

  try {
    const register = runCli(["agent", "register"], env);
    assert.equal(register.status, 0, register.stderr);
    const registered = JSON.parse(register.stdout) as { agent: { agentId: string } };
    const agentId = registered.agent.agentId;

    const send = runCli(["inbox", "send", "--agent-id", agentId, "--message", "compact test message"], env);
    assert.equal(send.status, 0, send.stderr);

    // Default (compact) mode: should NOT contain verbose fields
    const compactRead = runCli(["inbox", "read", "--agent-id", agentId, "--include-acked"], env);
    assert.equal(compactRead.status, 0, compactRead.stderr);
    const compactPayload = JSON.parse(compactRead.stdout) as { entries: Array<Record<string, unknown>> };
    assert.equal(compactPayload.entries.length, 1);
    const compactEntry = compactPayload.entries[0];
    assert.ok(compactEntry.entryId, "compact entry should have entryId");
    assert.ok(compactEntry.summary, "compact entry should have summary");
    assert.ok(compactEntry.kind, "compact entry should have kind");
    assert.ok(compactEntry.metadata, "compact entry should have metadata");
    assert.equal(compactEntry.rawPayload, undefined, "compact entry should NOT have rawPayload");
    assert.equal(compactEntry.providerRawPayload, undefined, "compact entry should NOT have providerRawPayload");
    assert.equal(compactEntry.item, undefined, "compact entry should NOT have item");
    assert.equal(compactEntry.itemId, undefined, "compact entry should NOT have itemId");
    assert.equal(compactEntry.inboxId, undefined, "compact entry should NOT have inboxId");
    assert.equal(compactEntry.sequence, undefined, "compact entry should NOT have sequence");
    assert.equal(compactEntry.itemIds, undefined, "compact entry should NOT have itemIds");
    assert.equal(compactEntry.firstItemAt, undefined, "compact entry should NOT have firstItemAt");

    // --full mode: should contain all fields including verbose ones
    const fullRead = runCli(["inbox", "read", "--agent-id", agentId, "--include-acked", "--full"], env);
    assert.equal(fullRead.status, 0, fullRead.stderr);
    const fullPayload = JSON.parse(fullRead.stdout) as { entries: Array<Record<string, unknown>> };
    assert.equal(fullPayload.entries.length, 1);
    const fullEntry = fullPayload.entries[0];
    assert.ok(fullEntry.entryId, "full entry should have entryId");
    assert.ok(fullEntry.rawPayload, "full entry should have rawPayload");
    assert.ok(fullEntry.itemId, "full entry should have itemId");
    assert.ok(fullEntry.inboxId, "full entry should have inboxId");
    assert.ok(fullEntry.sequence !== undefined, "full entry should have sequence");
    assert.ok(fullEntry.itemIds, "full entry should have itemIds");
    assert.ok(fullEntry.firstItemAt, "full entry should have firstItemAt");
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli one-shot list and read commands accept --limit", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-limit-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%983",
    CODEX_THREAD_ID: "thread-cli-limit",
  };

  try {
    const futureAt = new Date(Date.now() + 60_000).toISOString();
    const register = runCli(["agent", "register"], env);
    assert.equal(register.status, 0, register.stderr);
    const registered = JSON.parse(register.stdout) as { agent: { agentId: string } };
    const agentId = registered.agent.agentId;

    const timer = runCli([
      "timer",
      "add",
      "--agent-id",
      agentId,
      "--at",
      futureAt,
      "--message",
      "cap timer results",
    ], env);
    assert.equal(timer.status, 0, timer.stderr);

    const sendOne = runCli(["inbox", "send", "--agent-id", agentId, "--message", "first"], env);
    assert.equal(sendOne.status, 0, sendOne.stderr);
    const sendTwo = runCli(["inbox", "send", "--agent-id", agentId, "--message", "second"], env);
    assert.equal(sendTwo.status, 0, sendTwo.stderr);

    for (const args of [
      ["host", "list", "--limit", "1"],
      ["stream", "list", "--limit", "1"],
      ["source", "list", "--limit", "1"],
      ["agent", "list", "--limit", "1"],
      ["agent", "target", "list", agentId, "--limit", "1"],
      ["timer", "list", "--agent-id", agentId, "--limit", "1"],
      ["subscription", "list", "--agent-id", agentId, "--limit", "1"],
      ["inbox", "list", "--limit", "1"],
    ] as string[][]) {
      const result = runCli(args, env);
      assert.equal(result.status, 0, result.stderr);
    }

    const read = runCli(["inbox", "read", "--agent-id", agentId, "--include-acked", "--limit", "1"], env);
    assert.equal(read.status, 0, read.stderr);
    const payload = JSON.parse(read.stdout) as { entries: Array<unknown> };
    assert.equal(payload.entries.length, 1);
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli inbox send writes a direct text message into the target inbox", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-send-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%963",
    CODEX_THREAD_ID: "thread-send",
  };

  try {
    const register = runCli(["agent", "register"], env);
    assert.equal(register.status, 0, register.stderr);
    const registered = JSON.parse(register.stdout) as { agent: { agentId: string } };

    const send = runCli([
      "inbox",
      "send",
      "--agent-id",
      registered.agent.agentId,
      "--message",
      "Review PR #51 CI failure and push a fix.",
      "--sender",
      "local-script",
    ], env);
    assert.equal(send.status, 0, send.stderr);
    const delivered = JSON.parse(send.stdout) as { itemId: string; inboxId: string; activated: boolean };
    assert.equal(delivered.activated, true);

    const read = runCli(["inbox", "read", "--agent-id", registered.agent.agentId, "--include-acked", "--full"], env);
    assert.equal(read.status, 0, read.stderr);
    const payload = JSON.parse(read.stdout) as { entries: Array<{ itemId: string; rawPayload: Record<string, unknown> }> };
    assert.equal(payload.entries.length, 1);
    assert.equal(payload.entries[0].itemId, delivered.itemId);
    assert.deepEqual(payload.entries[0].rawPayload, {
      type: "direct_text_message",
      message: "Review PR #51 CI failure and push a fix.",
      sender: "local-script",
    });
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli deliver actions exposes handle-scoped delivery operations", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-deliver-actions-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%9631",
    CODEX_THREAD_ID: "thread-deliver-actions",
  };

  try {
    const result = runCli([
      "deliver",
      "actions",
      "--provider",
      "github",
      "--surface",
      "pull_request_comment",
      "--target",
      "holon-run/agentinbox#111",
    ], env);
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout) as { operations: Array<{ name: string }> };
    assert.deepEqual(
      payload.operations.map((operation) => operation.name),
      ["add_comment", "close_issue", "reopen_issue", "merge_pull_request"],
    );
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli deliver invoke requires input-json", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-deliver-invoke-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%9632",
    CODEX_THREAD_ID: "thread-deliver-invoke",
  };

  try {
    const result = runCli([
      "deliver",
      "invoke",
      "--provider",
      "github",
      "--surface",
      "pull_request_comment",
      "--target",
      "holon-run/agentinbox#111",
      "--operation",
      "add_comment",
    ], env);
    assert.notEqual(result.status, 0);
    assert.match(
      result.stderr,
      /usage: agentinbox deliver invoke \(\-\-handle-json JSON \| \-\-provider PROVIDER \-\-surface SURFACE \-\-target TARGET\) \-\-operation NAME \-\-input-json JSON \[\-\-source-id SOURCE_ID\]/,
    );
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli deliver reports unsupported dynamic surfaces with actions help", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-deliver-help-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%9633",
    CODEX_THREAD_ID: "thread-deliver-help",
  };

  try {
    const result = runCli([
      "deliver",
      "actions",
      "--provider",
      "feishu",
      "--surface",
      "group_message",
      "--target",
      "oc_chat",
    ], env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /HTTP 400/);
    assert.match(result.stderr, /unsupported delivery surface for feishu: group_message/);
    assert.match(result.stderr, /Supported surfaces for feishu: message_reply, chat_message/);
    assert.match(result.stderr, /agentinbox deliver actions --provider feishu --surface group_message --target oc_chat/);
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli agent resume and target resume commands are available", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-agent-resume-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%964",
    CODEX_THREAD_ID: "thread-agent-resume-cli",
  };

  try {
    const register = runCli(["agent", "register"], env);
    assert.equal(register.status, 0, register.stderr);
    const registered = JSON.parse(register.stdout) as { agent: { agentId: string }; terminalTarget: { targetId: string } };

    const targetResume = runCli([
      "agent",
      "target",
      "resume",
      registered.agent.agentId,
      registered.terminalTarget.targetId,
    ], env);
    assert.equal(targetResume.status, 0, targetResume.stderr);
    const targetPayload = JSON.parse(targetResume.stdout) as { resumed: boolean; status: string; reason: string };
    assert.equal(targetPayload.resumed, false);
    assert.equal(targetPayload.status, "active");
    assert.equal(targetPayload.reason, "already_active");

    const agentResume = runCli(["agent", "resume", registered.agent.agentId], env);
    assert.equal(agentResume.status, 0, agentResume.stderr);
    const agentPayload = JSON.parse(agentResume.stdout) as { resumed: boolean; agent: { status: string }; targets: Array<{ reason: string }> };
    assert.equal(agentPayload.resumed, false);
    assert.equal(agentPayload.agent.status, "active");
    assert.equal(agentPayload.targets[0]?.reason, "already_active");
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli timer add and list manage agent-bound reminder timers", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-timer-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%962",
    CODEX_THREAD_ID: "thread-timer-cli",
  };

  try {
    const register = runCli(["agent", "register"], env);
    assert.equal(register.status, 0, register.stderr);
    const registered = JSON.parse(register.stdout) as { agent: { agentId: string } };

    const add = runCli([
      "timer",
      "add",
      "--agent-id",
      registered.agent.agentId,
      "--every",
      "60m",
      "--message",
      "Daily review reminder",
    ], env);
    assert.equal(add.status, 0, add.stderr);
    const timer = JSON.parse(add.stdout) as { scheduleId: string; mode: string; intervalMs: number };
    assert.equal(timer.mode, "every");
    assert.equal(timer.intervalMs, 3_600_000);

    const listed = runCli(["timer", "list", "--agent-id", registered.agent.agentId], env);
    assert.equal(listed.status, 0, listed.stderr);
    const payload = JSON.parse(listed.stdout) as { timers: Array<{ scheduleId: string; agentId: string }> };
    assert.equal(payload.timers.length, 1);
    assert.equal(payload.timers[0].scheduleId, timer.scheduleId);
    assert.equal(payload.timers[0].agentId, registered.agent.agentId);
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli subscription add accepts filter-file and filter-stdin and echoes normalized filter", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-filter-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%931",
    CODEX_THREAD_ID: "thread-filter",
  };

  try {
    const source = addCliSource(env, "local_event", "cli-filter-demo", "events", "cli-filter-demo");

    const filterFilePath = path.join(homeDir, "filter.json");
    fs.writeFileSync(filterFilePath, JSON.stringify({
      metadata: {
        status: "completed",
        nested: {
          branch: "main",
        },
      },
      expr: "metadata.status != 'queued'",
    }, null, 2));

    const fromFile = runCli([
      "subscription",
      "add",
      source.sourceId,
      "--filter-file",
      filterFilePath,
    ], env);
    assert.equal(fromFile.status, 0, fromFile.stderr);
    const fileResult = JSON.parse(fromFile.stdout) as {
      filter: {
        metadata: {
          status: string;
          nested: {
            branch: string;
          };
        };
        expr: string;
      };
    };
    assert.deepEqual(fileResult.filter, {
      metadata: {
        status: "completed",
        nested: {
          branch: "main",
        },
      },
      expr: "metadata.status != 'queued'",
    });

    const fromStdin = runCli([
      "subscription",
      "add",
      source.sourceId,
      "--filter-stdin",
    ], env, 25_000, JSON.stringify({
      payload: {
        review: {
          state: "changes_requested",
        },
      },
      expr: "payload.review.state == 'changes_requested'",
    }));
    assert.equal(fromStdin.status, 0, fromStdin.stderr);
    const stdinResult = JSON.parse(fromStdin.stdout) as {
      filter: {
        payload: {
          review: {
            state: string;
          };
        };
        expr: string;
      };
    };
    assert.deepEqual(stdinResult.filter, {
      payload: {
        review: {
          state: "changes_requested",
        },
      },
      expr: "payload.review.state == 'changes_requested'",
    });

    const conflicting = runCli([
      "subscription",
      "add",
      source.sourceId,
      "--filter-json",
      "{\"metadata\":{\"status\":\"completed\"}}",
      "--filter-file",
      filterFilePath,
    ], env);
    assert.notEqual(conflicting.status, 0);
    assert.match(conflicting.stderr, /only one of --filter-json, --filter-file, or --filter-stdin/);

    const emptyObjectJson = runCli([
      "subscription",
      "add",
      source.sourceId,
      "--filter-json",
      "{}",
    ], env);
    assert.notEqual(emptyObjectJson.status, 0);
    assert.match(emptyObjectJson.stderr, /invalid --filter-json: expected a non-empty JSON object/);

    const emptyFilePath = path.join(homeDir, "empty-filter.json");
    fs.writeFileSync(emptyFilePath, "");
    const emptyFile = runCli([
      "subscription",
      "add",
      source.sourceId,
      "--filter-file",
      emptyFilePath,
    ], env);
    assert.notEqual(emptyFile.status, 0);
    assert.match(emptyFile.stderr, /invalid filter file .*empty-filter\.json: expected a non-empty JSON object/);

    const emptyObjectFilePath = path.join(homeDir, "empty-object-filter.json");
    fs.writeFileSync(emptyObjectFilePath, "{}");
    const emptyObjectFile = runCli([
      "subscription",
      "add",
      source.sourceId,
      "--filter-file",
      emptyObjectFilePath,
    ], env);
    assert.notEqual(emptyObjectFile.status, 0);
    assert.match(emptyObjectFile.stderr, /invalid filter file .*empty-object-filter\.json: expected a non-empty JSON object/);

    const emptyStdin = runCli([
      "subscription",
      "add",
      source.sourceId,
      "--filter-stdin",
    ], env, 25_000, "");
    assert.notEqual(emptyStdin.status, 0);
    assert.match(emptyStdin.stderr, /invalid stdin filter: expected a non-empty JSON object/);

    const emptyObjectStdin = runCli([
      "subscription",
      "add",
      source.sourceId,
      "--filter-stdin",
    ], env, 25_000, "{}");
    assert.notEqual(emptyObjectStdin.status, 0);
    assert.match(emptyObjectStdin.stderr, /invalid stdin filter: expected a non-empty JSON object/);
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli subscription add supports generic shortcut invocation", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-shortcut-"));
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%932",
    CODEX_THREAD_ID: "thread-shortcut",
  };

  try {
    const store = await AgentInboxStore.open(dbPath);
    const moduleDir = path.join(homeDir, "source-modules");
    fs.mkdirSync(moduleDir, { recursive: true });
    fs.writeFileSync(
      path.join(moduleDir, "cli-shortcut.mjs"),
      `export default {
  id: "demo.cli.shortcut",
  validateConfig() {},
  buildManagedSourceSpec() {
    return {
      endpoint: "https://example.com",
      mode: "poll",
      poll_config: {
        interval_secs: 30,
        extract_items_pointer: "",
        checkpoint_strategy: { type: "item_key", item_key_pointer: "/id", seen_window: 32 }
      }
    };
  },
  mapRawEvent() { return null; },
  listSubscriptionShortcuts() {
    return [{ name: "ticket", description: "Follow one ticket", argsSchema: [{ name: "id", type: "string", required: true, description: "Ticket id." }] }];
  },
  expandSubscriptionShortcut(input) {
    if (input.name !== "ticket") return null;
    return {
      filter: { metadata: { ticketId: input.args.id } },
      trackedResourceRef: "ticket:" + input.args.id,
      cleanupPolicy: { mode: "manual" }
    };
  }
};`,
      "utf8",
    );
    const source = {
      sourceId: "src_cli_shortcut_demo",
      hostId: "hst_cli_shortcut_demo",
      streamKind: "default",
      streamKey: "cli-shortcut-demo",
      sourceType: "remote_source" as const,
      sourceKey: "cli-shortcut-demo",
      configRef: null,
      config: {
        modulePath: "cli-shortcut.mjs",
        moduleConfig: {},
      },
      status: "active" as const,
      checkpoint: null,
      createdAt: "2026-04-14T00:00:00.000Z",
      updatedAt: "2026-04-14T00:00:00.000Z",
    };
    store.insertSource(source);

    const added = runCli([
      "subscription",
      "add",
      source.sourceId,
      "--shortcut",
      "ticket",
      "--shortcut-args-json",
      "{\"id\":\"A-7\"}",
    ], env);
    assert.equal(added.status, 0, added.stderr);
    const payload = JSON.parse(added.stdout) as {
      subscriptions: Array<{
        filter: Record<string, unknown>;
        trackedResourceRef: string | null;
        cleanupPolicy: Record<string, unknown>;
      }>;
    };
    assert.equal(payload.subscriptions.length, 1);
    assert.deepEqual(payload.subscriptions[0]?.filter, { metadata: { ticketId: "A-7" } });
    assert.equal(payload.subscriptions[0]?.trackedResourceRef, "ticket:A-7");
    assert.deepEqual(payload.subscriptions[0]?.cleanupPolicy, { mode: "manual" });

    const conflicting = runCli([
      "subscription",
      "add",
      source.sourceId,
      "--shortcut",
      "ticket",
      "--shortcut-args-json",
      "{\"id\":\"A-7\"}",
      "--filter-json",
      "{\"metadata\":{\"x\":1}}",
    ], env);
    assert.notEqual(conflicting.status, 0);
    assert.match(conflicting.stderr, /shortcut does not allow filter, trackedResourceRef, or cleanupPolicy flags/);
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli github pr shortcut with withCi returns created sibling subscriptions", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-github-shortcut-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
    TMUX_PANE: "%933",
    CODEX_THREAD_ID: "thread-github-shortcut",
  };

  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input), {
    homeDir,
    remoteSourceClient: new FakeRemoteSourceClient(),
    githubCallClient: new FakeGithubCallClient(),
  });
  service = new AgentInboxService(store, adapters);
  const server = createServer(service);

  try {
    store.insertSource({
      sourceId: "src_cli_github_repo",
      hostId: "hst_cli_github",
      streamKind: "repo_events",
      streamKey: "holon-run/agentinbox",
      sourceType: "github_repo",
      sourceKey: "holon-run/agentinbox",
      configRef: null,
      config: { owner: "holon-run", repo: "agentinbox", uxcAuth: "github-default" },
      status: "active",
      checkpoint: null,
      createdAt: "2026-04-14T00:00:00.000Z",
      updatedAt: "2026-04-14T00:00:00.000Z",
    });
    store.insertSource({
      sourceId: "src_cli_github_ci",
      hostId: "hst_cli_github",
      streamKind: "ci_runs",
      streamKey: "holon-run/agentinbox",
      sourceType: "github_repo_ci",
      sourceKey: "holon-run/agentinbox",
      configRef: null,
      config: { owner: "holon-run", repo: "agentinbox", uxcAuth: "github-default" },
      status: "active",
      checkpoint: null,
      createdAt: "2026-04-14T00:00:00.000Z",
      updatedAt: "2026-04-14T00:00:00.000Z",
    });
    await adapters.start();
    await service.start();
    const started = await startControlServer(server, { kind: "socket", socketPath });
    try {
      const added = await runCliAsync([
        "subscription",
        "add",
        "src_cli_github_repo",
        "--shortcut",
        "pr",
        "--shortcut-args-json",
        "{\"number\":93,\"withCi\":true}",
      ], env);
      assert.equal(added.status, 0, added.stderr);
      const payload = JSON.parse(added.stdout) as {
        subscriptions: Array<{
          sourceId: string;
          filter: Record<string, unknown>;
          trackedResourceRef: string | null;
          cleanupPolicy: Record<string, unknown>;
        }>;
      };
      assert.equal(payload.subscriptions.length, 2);
      assert.deepEqual(
        payload.subscriptions.map((subscription) => subscription.sourceId).sort(),
        ["src_cli_github_ci", "src_cli_github_repo"],
      );
      assert.deepEqual(
        payload.subscriptions.map((subscription) => subscription.trackedResourceRef),
        ["repo:holon-run/agentinbox:pr:93", "repo:holon-run/agentinbox:pr:93"],
      );
      assert.deepEqual(
        payload.subscriptions.map((subscription) => subscription.filter),
        [
          { metadata: { number: 93, isPullRequest: true } },
          {
            expr: "contains(metadata.pullRequestNumbers, 93) || ( metadata.headBranch == \"issue-93\" && ( metadata.headRepositoryFullName == \"holon-run/agentinbox\" || !exists(metadata.headRepositoryFullName) ) )",
          },
        ],
      );
      assert.deepEqual(payload.subscriptions.map((subscription) => subscription.cleanupPolicy), [
        { mode: "on_terminal" },
        { mode: "on_terminal" },
      ]);
    } finally {
      await started.close();
    }
  } finally {
    await adapters.stop();
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane subscriptions accept generic shortcut invocation", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-http-shortcut-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const moduleDir = path.join(homeDir, "source-modules");
  fs.mkdirSync(moduleDir, { recursive: true });
  fs.writeFileSync(
    path.join(moduleDir, "http-shortcut.mjs"),
    `export default {
  id: "demo.http.shortcut",
  validateConfig() {},
  buildManagedSourceSpec() {
    return {
      endpoint: "https://example.com",
      mode: "poll",
      poll_config: {
        interval_secs: 30,
        extract_items_pointer: "",
        checkpoint_strategy: { type: "item_key", item_key_pointer: "/id", seen_window: 32 }
      }
    };
  },
  mapRawEvent() { return null; },
  listSubscriptionShortcuts() {
    return [{ name: "ticket", description: "Follow one ticket", argsSchema: [{ name: "id", type: "string", required: true, description: "Ticket id." }] }];
  },
  expandSubscriptionShortcut(input) {
    if (input.name !== "ticket") return null;
    return {
      filter: { metadata: { ticketId: input.args.id } },
      trackedResourceRef: "ticket:" + input.args.id,
      cleanupPolicy: { mode: "manual" }
    };
  }
};`,
    "utf8",
  );

  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input), {
    homeDir,
    remoteSourceClient: new FakeRemoteSourceClient(),
    githubCallClient: new FakeGithubCallClient(),
  });
  service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  try {
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      const client = new AgentInboxClient({
        kind: "socket",
        socketPath,
        source: "flag",
      });
      const host = await client.request<{ hostId: string }>("/hosts", {
        hostType: "remote_source",
        hostKey: "http-shortcut-demo",
        config: {},
      });
      assert.equal(host.statusCode, 200);
      const source = await client.request<{ sourceId: string }>("/sources", {
        hostId: host.data.hostId,
        streamKind: "default",
        streamKey: "http-shortcut-demo",
        config: {
          modulePath: "http-shortcut.mjs",
          moduleConfig: {},
        },
      });
      const registered = await client.request<{ agent: { agentId: string } }>("/agents", {
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "http-shortcut-thread",
        tmuxPaneId: "%950",
      });
      const subscription = await client.request<{
        subscriptions: Array<{
          filter: Record<string, unknown>;
          trackedResourceRef: string | null;
          cleanupPolicy: Record<string, unknown>;
        }>;
      }>("/subscriptions", {
        agentId: registered.data.agent.agentId,
        sourceId: source.data.sourceId,
        shortcut: {
          name: "ticket",
          args: { id: "A-9" },
        },
      });
      assert.equal(subscription.statusCode, 200);
      assert.equal(subscription.data.subscriptions.length, 1);
      assert.deepEqual(subscription.data.subscriptions[0]?.filter, { metadata: { ticketId: "A-9" } });
      assert.equal(subscription.data.subscriptions[0]?.trackedResourceRef, "ticket:A-9");
      assert.deepEqual(subscription.data.subscriptions[0]?.cleanupPolicy, { mode: "manual" });
    } finally {
      await started.close();
    }
  } finally {
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane github pr shortcut with withCi returns created sibling subscriptions", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-http-github-shortcut-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");

  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input), {
    homeDir,
    remoteSourceClient: new FakeRemoteSourceClient(),
    githubCallClient: new FakeGithubCallClient(),
  });
  service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  try {
    const repoSource = await service.registerSource({
      sourceType: "github_repo",
      sourceKey: "holon-run/agentinbox",
      config: { owner: "holon-run", repo: "agentinbox", uxcAuth: "github-default" },
    });
    const ciSource = await service.registerSource({
      sourceType: "github_repo_ci",
      sourceKey: "holon-run/agentinbox",
      config: { owner: "holon-run", repo: "agentinbox", uxcAuth: "github-default" },
    });
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      const client = new AgentInboxClient({
        kind: "socket",
        socketPath,
        source: "flag",
      });
      const registered = await client.request<{ agent: { agentId: string } }>("/agents", {
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "http-github-shortcut-thread",
        tmuxPaneId: "%951",
      });
      const subscription = await client.request<{
        subscriptions: Array<{
          sourceId: string;
          filter: Record<string, unknown>;
          trackedResourceRef: string | null;
          cleanupPolicy: Record<string, unknown>;
        }>;
      }>("/subscriptions", {
        agentId: registered.data.agent.agentId,
        sourceId: repoSource.sourceId,
        shortcut: {
          name: "pr",
          args: { number: 93, withCi: true },
        },
      });
      assert.equal(subscription.statusCode, 200);
      assert.equal(subscription.data.subscriptions.length, 2);
      assert.deepEqual(
        subscription.data.subscriptions.map((created) => created.sourceId).sort(),
        [ciSource.sourceId, repoSource.sourceId].sort(),
      );
      assert.deepEqual(
        subscription.data.subscriptions.map((created) => created.trackedResourceRef),
        ["repo:holon-run/agentinbox:pr:93", "repo:holon-run/agentinbox:pr:93"],
      );
      assert.deepEqual(
        subscription.data.subscriptions.map((created) => created.filter),
        [
          { metadata: { number: 93, isPullRequest: true } },
          {
            expr: "contains(metadata.pullRequestNumbers, 93) || ( metadata.headBranch == \"issue-93\" && ( metadata.headRepositoryFullName == \"holon-run/agentinbox\" || !exists(metadata.headRepositoryFullName) ) )",
          },
        ],
      );
      assert.deepEqual(subscription.data.subscriptions.map((created) => created.cleanupPolicy), [
        { mode: "on_terminal" },
        { mode: "on_terminal" },
      ]);
    } finally {
      await started.close();
    }
  } finally {
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane stream schema preview resolves remote modules without persistence", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-http-schema-preview-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const moduleDir = path.join(homeDir, "source-modules");
  fs.mkdirSync(moduleDir, { recursive: true });
  fs.writeFileSync(
    path.join(moduleDir, "preview.mjs"),
    `export default {
  id: "demo.http.preview",
  validateConfig(source) {
    if (!source.config.token) throw new Error("preview token required");
  },
  buildManagedSourceSpec() {
    return {
      endpoint: "https://example.com",
      mode: "poll",
      poll_config: {
        interval_secs: 30,
        extract_items_pointer: "",
        checkpoint_strategy: { type: "item_key", item_key_pointer: "/id", seen_window: 32 }
      }
    };
  },
  mapRawEvent() { return null; },
  describeCapabilities() {
    return {
      sourceKind: "remote:demo.http.preview",
      metadataFields: [{ name: "ticketId", type: "string", description: "Ticket id." }]
    };
  }
};`,
    "utf8",
  );

  const store = await AgentInboxStore.open(dbPath);
  const adapters = new AdapterRegistry(store, async () => ({ appended: 0, deduped: 0 }), { homeDir });
  const service = new AgentInboxService(store, adapters);
  const server = createServer(service);

  try {
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      const client = new AgentInboxClient({
        kind: "socket",
        socketPath,
        source: "flag",
      });
      const preview = await client.request<{
        sourceType: string;
        hostType: string;
        sourceKind: string;
        implementationId: string;
      }>("/streams/schema-preview", {
        sourceRef: "remote:demo.http.preview",
        config: {
          modulePath: "preview.mjs",
          moduleConfig: { token: "demo-token" },
        },
      }, "POST");
      assert.equal(preview.statusCode, 200);
      assert.equal(preview.data.sourceType, "remote_source");
      assert.equal(preview.data.hostType, "remote_source");
      assert.equal(preview.data.sourceKind, "remote:demo.http.preview");
      assert.equal(preview.data.implementationId, "demo.http.preview");
      assert.equal(store.listSources().length, 0);
    } finally {
      await started.close();
    }
  } finally {
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane follow ensures sources and dedupes subscriptions", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-http-follow-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");

  const store = await AgentInboxStore.open(dbPath);
  const adapters = new AdapterRegistry(store, async () => ({ appended: 0, deduped: 0 }), {
    homeDir,
    remoteSourceClient: new FakeRemoteSourceClient(),
    githubCallClient: new FakeGithubCallClient(),
  });
  const service = new AgentInboxService(store, adapters);
  const server = createServer(service);

  try {
    await adapters.start();
    await service.start();
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      const client = new AgentInboxClient({
        kind: "socket",
        socketPath,
        source: "flag",
      });
      const registered = service.registerAgent({
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "http-follow-thread",
        tmuxPaneId: "%http-follow",
      });
      const first = await client.request<{
        templateId: string;
        sources: Array<{ created: boolean }>;
        subscriptions: Array<{ created: boolean }>;
      }>("/follow", {
        agentId: registered.agent.agentId,
        providerOrKind: "github",
        template: "pr",
        templateArgs: {
          owner: "holon-run",
          repo: "agentinbox",
          number: 93,
          withCi: true,
        },
      }, "POST");
      assert.equal(first.statusCode, 200);
      assert.equal(first.data.templateId, "github.pr");
      assert.deepEqual(first.data.sources.map((source) => source.created), [true, true]);
      assert.deepEqual(first.data.subscriptions.map((subscription) => subscription.created), [true, true]);

      const second = await client.request<{
        sources: Array<{ created: boolean }>;
        subscriptions: Array<{ created: boolean }>;
      }>("/follow", {
        agentId: registered.agent.agentId,
        providerOrKind: "github",
        template: "pr",
        templateArgs: {
          owner: "holon-run",
          repo: "agentinbox",
          number: 93,
          withCi: true,
        },
      }, "POST");
      assert.equal(second.statusCode, 200);
      assert.deepEqual(second.data.sources.map((source) => source.created), [false, false]);
      assert.deepEqual(second.data.subscriptions.map((subscription) => subscription.created), [false, false]);
    } finally {
      await started.close();
    }
  } finally {
    await adapters.stop();
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane follow rejects invalid startPolicy at schema validation time", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "aix-follow-sp-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");

  const store = await AgentInboxStore.open(dbPath);
  const adapters = new AdapterRegistry(store, async () => ({ appended: 0, deduped: 0 }), { homeDir });
  const service = new AgentInboxService(store, adapters);
  const server = createServer(service);

  try {
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      const client = new AgentInboxClient({
        kind: "socket",
        socketPath,
        source: "flag",
      });
      const registered = service.registerAgent({
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "http-follow-start-policy-thread",
        tmuxPaneId: "%http-follow-start-policy",
      });
      const response = await client.request<{ error?: string }>("/follow", {
        agentId: registered.agent.agentId,
        providerOrKind: "github",
        template: "pr",
        startPolicy: "bogus",
        templateArgs: {
          owner: "holon-run",
          repo: "agentinbox",
          number: 93,
        },
      }, "POST");
      assert.equal(response.statusCode, 400);
    } finally {
      await started.close();
    }
  } finally {
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane stream schema preview returns 400 for invalid preview inputs", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-http-schema-preview-error-"));
  const socketPath = path.join(os.tmpdir(), `aix-preview-${process.pid}-${Date.now()}.sock`);
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const moduleDir = path.join(homeDir, "source-modules");
  fs.mkdirSync(moduleDir, { recursive: true });
  fs.writeFileSync(
    path.join(moduleDir, "preview-error.mjs"),
    `export default {
  id: "demo.http.preview.error",
  validateConfig(source) {
    if (!source.config.token) throw new Error("preview token required");
  },
  buildManagedSourceSpec() {
    return {
      endpoint: "https://example.com",
      mode: "poll",
      poll_config: {
        interval_secs: 30,
        extract_items_pointer: "",
        checkpoint_strategy: { type: "item_key", item_key_pointer: "/id", seen_window: 32 }
      }
    };
  },
  mapRawEvent() { return null; }
};`,
    "utf8",
  );

  const store = await AgentInboxStore.open(dbPath);
  const adapters = new AdapterRegistry(store, async () => ({ appended: 0, deduped: 0 }), { homeDir });
  const service = new AgentInboxService(store, adapters);
  const server = createServer(service);

  try {
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      const client = new AgentInboxClient({
        kind: "socket",
        socketPath,
        source: "flag",
      });
      const preview = await client.request<{ error: string }>("/streams/schema-preview", {
        sourceRef: "remote:demo.http.preview.error",
        config: {
          modulePath: "preview-error.mjs",
          moduleConfig: {},
        },
      }, "POST");
      assert.equal(preview.statusCode, 400);
      assert.match(preview.data.error, /preview failed: preview token required/);
      assert.equal(store.listSources().length, 0);
    } finally {
      await started.close();
    }
  } finally {
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane shortcut validation errors return 400 instead of 500", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-http-shortcut-error-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const moduleDir = path.join(homeDir, "source-modules");
  fs.mkdirSync(moduleDir, { recursive: true });
  fs.writeFileSync(
    path.join(moduleDir, "http-shortcut-error.mjs"),
    `export default {
  id: "demo.http.shortcut.error",
  validateConfig() {},
  buildManagedSourceSpec() {
    return {
      endpoint: "https://example.com",
      mode: "poll",
      poll_config: {
        interval_secs: 30,
        extract_items_pointer: "",
        checkpoint_strategy: { type: "item_key", item_key_pointer: "/id", seen_window: 32 }
      }
    };
  },
  mapRawEvent() { return null; },
  expandSubscriptionShortcut(input) {
    if (input.name !== "ticket") return null;
    return {
      filter: { metadata: { ticketId: input.args.id } },
      trackedResourceRef: "ticket:" + input.args.id,
      cleanupPolicy: { mode: "manual" }
    };
  }
};`,
    "utf8",
  );

  const store = await AgentInboxStore.open(dbPath);
  const adapters = new AdapterRegistry(store, async () => ({ appended: 0, deduped: 0 }), { homeDir });
  const service = new AgentInboxService(store, adapters);
  const server = createServer(service);
  let started: Awaited<ReturnType<typeof startControlServer>> | null = null;

  try {
    const source = {
      sourceId: "src_http_shortcut_error_demo",
      hostId: "hst_http_shortcut_error_demo",
      streamKind: "default",
      streamKey: "http-shortcut-error-demo",
      sourceType: "remote_source" as const,
      sourceKey: "http-shortcut-error-demo",
      configRef: null,
      config: {
        modulePath: "http-shortcut-error.mjs",
        moduleConfig: {},
      },
      status: "active" as const,
      checkpoint: null,
      createdAt: "2026-04-14T00:00:00.000Z",
      updatedAt: "2026-04-14T00:00:00.000Z",
    };
    store.insertSource(source);
    const registered = service.registerAgent({
      backend: "iterm2",
      runtimeKind: "codex",
      runtimeSessionId: "http-shortcut-error-thread",
      mode: "agent_prompt",
      termProgram: "iTerm.app",
      itermSessionId: "http-shortcut-error-session",
    });

    started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    const client = new AgentInboxClient({
      kind: "socket",
      socketPath,
      source: "flag",
    });

    const response = await client.request<Record<string, unknown>>("/subscriptions", {
      agentId: registered.agent.agentId,
      sourceId: source.sourceId,
      shortcut: { name: "ticket", args: { id: "A-9" } },
      filter: { metadata: { x: 1 } },
    }, "POST");
    assert.equal(response.statusCode, 400);
    assert.match(String(response.data.error), /shortcut does not allow filter, trackedResourceRef, or cleanupPolicy/);
  } finally {
    if (started) {
      await started.close();
    }
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli source pause rejects unsupported local_event sources", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-source-pause-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
  };

  try {
    const source = addCliSource(env, "local_event", "cli-pause-demo", "events", "cli-pause-demo");

    const paused = runCli(["source", "pause", source.sourceId], env);
    assert.notEqual(paused.status, 0);
    assert.match(paused.stderr, /source type local_event does not support pause/);

    const resumed = runCli(["source", "resume", source.sourceId], env);
    assert.notEqual(resumed.status, 0);
    assert.match(resumed.stderr, /source type local_event does not support resume/);
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("cli source update patches config in place", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-cli-source-update-"));
  const env = {
    ...process.env,
    AGENTINBOX_HOME: homeDir,
    ITERM_SESSION_ID: "",
    TERM_SESSION_ID: "",
    TERM_PROGRAM: "",
  };

  try {
    const source = addCliSource(
      env,
      "local_event",
      "cli-update-demo",
      "events",
      "cli-update-demo",
      "{\"channel\":\"engineering\"}",
    );

    const updated = runCli([
      "source",
      "update",
      source.sourceId,
      "--config-json",
      "{\"channel\":\"infra\"}",
      "--config-ref",
      "config://cli-update",
    ], env);
    assert.equal(updated.status, 0, updated.stderr);
    const updatedPayload = JSON.parse(updated.stdout) as {
      updated: boolean;
      source: {
        sourceId: string;
        configRef: string;
        config: { channel: string };
      };
    };
    assert.equal(updatedPayload.updated, true);
    assert.equal(updatedPayload.source.sourceId, source.sourceId);
    assert.equal(updatedPayload.source.configRef, "config://cli-update");
    assert.deepEqual(updatedPayload.source.config, { channel: "infra" });

    const clearedRef = runCli([
      "source",
      "update",
      source.sourceId,
      "--clear-config-ref",
    ], env);
    assert.equal(clearedRef.status, 0, clearedRef.stderr);
    const clearedPayload = JSON.parse(clearedRef.stdout) as {
      updated: boolean;
      source: {
        configRef: string | null;
      };
    };
    assert.equal(clearedPayload.updated, true);
    assert.equal(clearedPayload.source.configRef, null);
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("e2e control plane can register an agent, route events, watch inbox, and send aggregated activation webhook", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-e2e-home-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");

  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input));
  service = new AgentInboxService(store, adapters, undefined, undefined, {
    windowMs: 40,
    maxItems: 20,
  }, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  let resolveWebhook: ((activation: Activation) => void) | null = null;
  const webhookReceived = new Promise<Activation>((resolve) => {
    resolveWebhook = resolve;
  });
  const webhookServer = http.createServer(async (req, res) => {
    assert.equal(req.method, "POST");
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.from(chunk));
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Activation;
    res.statusCode = 204;
    res.end(() => {
      resolveWebhook?.(payload);
    });
  });

  try {
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      await new Promise<void>((resolve) => {
        webhookServer.listen(0, "127.0.0.1", () => resolve());
      });
      const address = webhookServer.address();
      assert.ok(address && typeof address === "object");
      const webhookUrl = `http://127.0.0.1:${address.port}/activate`;

      const client = new AgentInboxClient({
        kind: "socket",
        socketPath,
        source: "flag",
      });

      const agentResponse = await client.request<{
        agent: { agentId: string };
        terminalTarget: { targetId: string };
      }>("/agents", {
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "thread-e2e",
        tmuxPaneId: "%99",
        notifyLeaseMs: 200,
      });
      assert.equal(agentResponse.statusCode, 200);
      const agentId = agentResponse.data.agent.agentId;

      const targetResponse = await client.request<{ targetId: string }>(`/agents/${encodeURIComponent(agentId)}/targets`, {
        kind: "webhook",
        url: webhookUrl,
        activationMode: "activation_only",
      });
      assert.equal(targetResponse.statusCode, 200);

      const hostResponse = await client.request<{ hostId: string }>("/hosts", {
        hostType: "local_event",
        hostKey: "e2e-local",
        config: {},
      });
      assert.equal(hostResponse.statusCode, 200);

      const sourceResponse = await client.request<{ sourceId: string }>("/sources", {
        hostId: hostResponse.data.hostId,
        streamKind: "events",
        streamKey: "e2e-demo",
        config: {},
      });
      assert.equal(sourceResponse.statusCode, 200);

      const schemaResponse = await client.request<{ sourceId: string; metadataFields: unknown[] }>(
        `/sources/${encodeURIComponent(sourceResponse.data.sourceId)}/schema`,
        undefined,
        "GET",
      );
      assert.equal(schemaResponse.statusCode, 200);
      assert.ok(schemaResponse.data.metadataFields.length > 0);

      const subscriptionResponse = await client.request<{
        subscriptions: Array<{
          subscriptionId: string;
          trackedResourceRef: string | null;
          cleanupPolicy: Record<string, unknown>;
        }>;
      }>("/subscriptions", {
        agentId,
        sourceId: sourceResponse.data.sourceId,
        filter: { metadata: { channel: "engineering" } },
        trackedResourceRef: "pr:69",
        cleanupPolicy: {
          mode: "on_terminal_or_at",
          at: "2026-05-01T00:00:00.000Z",
          gracePeriodSecs: 120,
        },
        startPolicy: "earliest",
      });
      assert.equal(subscriptionResponse.statusCode, 200);
      assert.equal(subscriptionResponse.data.subscriptions.length, 1);
      assert.equal(subscriptionResponse.data.subscriptions[0]?.trackedResourceRef, "pr:69");
      assert.deepEqual(subscriptionResponse.data.subscriptions[0]?.cleanupPolicy, {
        mode: "on_terminal_or_at",
        at: "2026-05-01T00:00:00.000Z",
        gracePeriodSecs: 120,
      });

      const appendResponse = await client.request<{ appended: number }>(`/sources/${encodeURIComponent(sourceResponse.data.sourceId)}/events`, {
        sourceNativeId: "evt-e2e-1",
        eventVariant: "message.created",
        occurredAt: "2026-04-05T00:00:00Z",
        metadata: { channel: "engineering", subject: "hello" },
        rawPayload: { text: "hello from local event source" },
      });
      assert.equal(appendResponse.statusCode, 200);
      assert.equal(appendResponse.data.appended, 1);

      const pollResponse = await client.request<SubscriptionPollResult>(
        `/subscriptions/${subscriptionResponse.data.subscriptions[0]?.subscriptionId}/poll`,
        {},
      );
      assert.equal(pollResponse.statusCode, 200);
      assert.equal(pollResponse.data.inboxItemsCreated, 1);

      const activation = await waitFor(webhookReceived, 1_000, "timed out waiting for activation webhook");
      assert.equal(activation.agentId, agentId);
      assert.equal(activation.targetKind, "webhook");
      assert.equal(activation.newItemCount, 1);
      assert.ok(activation.latestEntryId);

      const inboxResponse = await client.request<{ entries: Array<{ entryId: string }> }>(
        `/agents/${encodeURIComponent(agentId)}/inbox/entries`,
        undefined,
        "GET",
      );
      assert.equal(inboxResponse.statusCode, 200);
      assert.equal(inboxResponse.data.entries.length, 1);

      const ackResponse = await client.request<{ acked: number }>(
        `/agents/${encodeURIComponent(agentId)}/inbox/ack`,
        { throughEntryId: inboxResponse.data.entries[0].entryId },
      );
      assert.equal(ackResponse.statusCode, 200);
      assert.equal(ackResponse.data.acked, 1);

      const unreadAfterAck = await client.request<{ entries: Array<{ entryId: string }> }>(
        `/agents/${encodeURIComponent(agentId)}/inbox/entries`,
        undefined,
        "GET",
      );
      assert.equal(unreadAfterAck.statusCode, 200);
      assert.equal(unreadAfterAck.data.entries.length, 0);

      const historyAfterAck = await client.request<{ entries: Array<{ entryId: string }> }>(
        `/agents/${encodeURIComponent(agentId)}/inbox/entries?include_acked=true`,
        undefined,
        "GET",
      );
      assert.equal(historyAfterAck.statusCode, 200);
      assert.equal(historyAfterAck.data.entries.length, 1);

      const removedSubscriptionId = subscriptionResponse.data.subscriptions[0]?.subscriptionId ?? "";
      const removeSubscriptionResponse = await client.request<{
        removed: boolean;
        subscriptionId: string;
        agentId: string;
        sourceId: string;
        trackedResourceRef: string | null;
      }>(
        `/subscriptions/${encodeURIComponent(removedSubscriptionId)}`,
        undefined,
        "DELETE",
      );
      assert.equal(removeSubscriptionResponse.statusCode, 200);
      assert.equal(removeSubscriptionResponse.data.removed, true);
      assert.equal(removeSubscriptionResponse.data.subscriptionId, removedSubscriptionId);
      assert.equal(removeSubscriptionResponse.data.agentId, agentId);
      assert.equal(removeSubscriptionResponse.data.sourceId, sourceResponse.data.sourceId);
      assert.equal(removeSubscriptionResponse.data.trackedResourceRef, "pr:69");

      const subscriptionsAfterDelete = await client.request<{ subscriptions: Array<{ subscriptionId: string }> }>(
        `/subscriptions?agent_id=${encodeURIComponent(agentId)}`,
        undefined,
        "GET",
      );
      assert.equal(subscriptionsAfterDelete.statusCode, 200);
      assert.equal(subscriptionsAfterDelete.data.subscriptions.length, 0);

      const invalidCleanupPolicyResponse = await client.request<{ error: string }>("/subscriptions", {
        agentId,
        sourceId: sourceResponse.data.sourceId,
        cleanupPolicy: {
          mode: "ephemeral",
        },
      });
      assert.equal(invalidCleanupPolicyResponse.statusCode, 400);
      assert.match(invalidCleanupPolicyResponse.data.error, /unsupported cleanup policy mode/);

    } finally {
      await started.close();
    }
  } finally {
    await adapters.stop();
    webhookServer.close();
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane accepts direct inbox text messages and rejects blank payloads", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-direct-http-home-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");

  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input));
  service = new AgentInboxService(store, adapters, undefined, undefined, {
    windowMs: 10,
    maxItems: 1,
  }, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  let resolveWebhook: ((activation: Activation) => void) | null = null;
  const webhookReceived = new Promise<Activation>((resolve) => {
    resolveWebhook = resolve;
  });
  const webhookServer = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.from(chunk));
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Activation;
    res.statusCode = 204;
    res.end(() => {
      resolveWebhook?.(payload);
    });
  });

  try {
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      await new Promise<void>((resolve) => {
        webhookServer.listen(0, "127.0.0.1", () => resolve());
      });
      const address = webhookServer.address();
      assert.ok(address && typeof address === "object");
      const webhookUrl = `http://127.0.0.1:${address.port}/activate`;

      const client = new AgentInboxClient({
        kind: "socket",
        socketPath,
        source: "flag",
      });

      const agentResponse = await client.request<{ agent: { agentId: string } }>("/agents", {
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "thread-direct-http",
        tmuxPaneId: "%164",
        notifyLeaseMs: 200,
      });
      assert.equal(agentResponse.statusCode, 200);
      const agentId = agentResponse.data.agent.agentId;

      const targetResponse = await client.request<{ targetId: string }>(`/agents/${encodeURIComponent(agentId)}/targets`, {
        kind: "webhook",
        url: webhookUrl,
        activationMode: "activation_with_items",
      });
      assert.equal(targetResponse.statusCode, 200);

      const sendResponse = await client.request<{ itemId: string; inboxId: string; activated: boolean }>(
        `/agents/${encodeURIComponent(agentId)}/inbox/items`,
        {
          message: "Review PR #51 CI failure and push a fix.",
          sender: "local-script",
        },
      );
      assert.equal(sendResponse.statusCode, 200);
      assert.equal(sendResponse.data.activated, true);

      const activation = await waitFor(webhookReceived, 1_000, "timed out waiting for direct inbox activation");
      assert.equal(activation.agentId, agentId);
      assert.equal(activation.newItemCount, 1);
      assert.equal(activation.items?.[0]?.eventVariant, "agentinbox.direct_text_message");

      const inboxResponse = await client.request<{ entries: Array<{ kind: string; item: { rawPayload: Record<string, unknown> } }> }>(
        `/agents/${encodeURIComponent(agentId)}/inbox/entries?include_acked=true`,
        undefined,
        "GET",
      );
      assert.equal(inboxResponse.statusCode, 200);
      assert.equal(inboxResponse.data.entries.length, 1);
      assert.equal(inboxResponse.data.entries[0].kind, "item");
      assert.deepEqual(inboxResponse.data.entries[0].item.rawPayload, {
        type: "direct_text_message",
        message: "Review PR #51 CI failure and push a fix.",
        sender: "local-script",
      });

      const invalidResponse = await client.request<{ error: string }>(
        `/agents/${encodeURIComponent(agentId)}/inbox/items`,
        { message: "   " },
      );
      assert.equal(invalidResponse.statusCode, 400);
      assert.match(invalidResponse.data.error, /direct inbox message must not be empty/);
    } finally {
      await started.close();
    }
  } finally {
    await adapters.stop();
    webhookServer.close();
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("HTTP inbox policy preserves omitted fields and accepts explicit null resets", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aix-policy-patch-"));
  const store = await AgentInboxStore.open(path.join(dir, "inbox.sqlite"));
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input));
  service = new AgentInboxService(store, adapters);
  const server = createServer(service);
  const socketPath = path.join(dir, "inbox.sock");
  const started = await startControlServer(server, { kind: "socket", socketPath });
  const client = new AgentInboxClient({ kind: "socket", socketPath, source: "flag" });
  try {
    const { agent } = await service.registerAgent({
      runtimeKind: "codex", backend: "tmux", tmuxPaneId: "%http-policy-patch",
    });
    const defaults = service.getInboxAggregationPolicy(agent.agentId);
    const url = `/agents/${agent.agentId}/inbox/policy`;
    const custom = { enabled: true, windowMs: 1234, maxItems: 7, maxThreadAgeMs: 5678 };
    assert.equal((await client.request(url, custom)).statusCode, 200);
    const partial = await client.request(url, { enabled: false });
    assert.equal(partial.statusCode, 200);
    assert.deepEqual(partial.data, { ...custom, enabled: false });
    const reset = await client.request(url, { maxItems: null });
    assert.equal(reset.statusCode, 200);
    assert.deepEqual(reset.data, { ...custom, enabled: false, maxItems: defaults.maxItems });
    assert.equal((await client.request(url, { maxItems: 0 })).statusCode, 400);
  } finally {
    await started.close();
    await service.stop();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cli inbox policy toggles preserve custom aggregation parameters", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "aix-cli-policy-patch-"));
  const env = { ...process.env, AGENTINBOX_HOME: homeDir, TMUX_PANE: "%policy-patch",
    CODEX_THREAD_ID: "policy-patch", ITERM_SESSION_ID: "", TERM_SESSION_ID: "", TERM_PROGRAM: "" };
  try {
    const set = runCli(["inbox", "policy", "set", "--enabled", "--window-ms", "1234",
      "--max-items", "7", "--max-thread-age-ms", "5678"], env);
    assert.equal(set.status, 0, set.stderr);
    const disabled = runCli(["inbox", "policy", "set", "--disabled"], env);
    assert.equal(disabled.status, 0, disabled.stderr);
    const policy = JSON.parse(disabled.stdout);
    assert.equal(policy.enabled, false);
    assert.equal(policy.windowMs, 1234);
    assert.equal(policy.maxItems, 7);
    assert.equal(policy.maxThreadAgeMs, 5678);
  } finally {
    void runCli(["daemon", "stop"], env);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane accepts notification policy thresholds for agent and webhook targets", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "aix-http-pol-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");

  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input));
  service = new AgentInboxService(store, adapters, undefined, undefined, {
    windowMs: 10,
    maxItems: 1,
  }, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  try {
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      const client = new AgentInboxClient({
        kind: "socket",
        socketPath,
        source: "flag",
      });

      const agentResponse = await client.request<{
        agent: { agentId: string };
        terminalTarget: { notifyLeaseMs: number; minUnackedItems: number | null; notificationPolicy?: { notifyLeaseMs: number; minUnackedItems: number | null } };
      }>("/agents", {
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "thread-policy-http",
        tmuxPaneId: "%166",
        notifyLeaseMs: 200,
        minUnackedItems: 3,
      });
      assert.equal(agentResponse.statusCode, 200);
      const agentId = agentResponse.data.agent.agentId;
      assert.equal(agentResponse.data.terminalTarget.notifyLeaseMs, 200);
      assert.equal(agentResponse.data.terminalTarget.minUnackedItems, 3);
      assert.deepEqual(agentResponse.data.terminalTarget.notificationPolicy, {
        notifyLeaseMs: 200,
        minUnackedItems: 3,
      });

      const targetResponse = await client.request<{
        targetId: string;
        notifyLeaseMs: number;
        minUnackedItems: number | null;
        notificationPolicy?: { notifyLeaseMs: number; minUnackedItems: number | null };
      }>(`/agents/${encodeURIComponent(agentId)}/targets`, {
        kind: "webhook",
        url: "http://127.0.0.1:9999/activate",
        activationMode: "activation_only",
        notifyLeaseMs: 300,
        minUnackedItems: 5,
      });
      assert.equal(targetResponse.statusCode, 200);
      assert.equal(targetResponse.data.notifyLeaseMs, 300);
      assert.equal(targetResponse.data.minUnackedItems, 5);
      assert.deepEqual(targetResponse.data.notificationPolicy, {
        notifyLeaseMs: 300,
        minUnackedItems: 5,
      });
    } finally {
      await started.close();
    }
  } finally {
    await adapters.stop();
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane exposes timer lifecycle endpoints and timer firing writes inbox items", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-timer-http-home-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");

  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input));
  service = new AgentInboxService(store, adapters, undefined, undefined, {
    windowMs: 10,
    maxItems: 1,
  }, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  try {
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      const client = new AgentInboxClient({
        kind: "socket",
        socketPath,
        source: "flag",
      });

      const agentResponse = await client.request<{ agent: { agentId: string } }>("/agents", {
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "thread-timer-http",
        tmuxPaneId: "%165",
        notifyLeaseMs: 200,
      });
      assert.equal(agentResponse.statusCode, 200);
      const agentId = agentResponse.data.agent.agentId;

      const addResponse = await client.request<{ scheduleId: string; mode: string; status: string }>(
        "/timers",
        {
          agentId,
          at: "2020-01-01T00:00:00.000Z",
          message: "Prepare today's task plan.",
        },
      );
      assert.equal(addResponse.statusCode, 200);
      assert.equal(addResponse.data.mode, "at");
      const scheduleId = addResponse.data.scheduleId;

      const listResponse = await client.request<{ timers: Array<{ scheduleId: string }> }>(
        `/timers?agent_id=${encodeURIComponent(agentId)}`,
        undefined,
        "GET",
      );
      assert.equal(listResponse.statusCode, 200);
      assert.equal(listResponse.data.timers.length, 1);

      await (service as unknown as { syncTimers(): Promise<void> }).syncTimers();
      const inboxResponse = await client.request<{ entries: Array<{ kind: string; item: { rawPayload: Record<string, unknown> } }> }>(
        `/agents/${encodeURIComponent(agentId)}/inbox/entries?include_acked=true`,
        undefined,
        "GET",
      );
      assert.equal(inboxResponse.statusCode, 200);
      assert.equal(inboxResponse.data.entries.length, 1);
      assert.equal(inboxResponse.data.entries[0].kind, "item");
      assert.deepEqual(inboxResponse.data.entries[0].item.rawPayload, {
        type: "timer_fired",
        scheduleId,
        message: "Prepare today's task plan.",
        sender: "timer",
      });

      const resumeResponse = await client.request<{ error: string }>(
        `/timers/${encodeURIComponent(scheduleId)}/resume`,
        {},
      );
      assert.equal(resumeResponse.statusCode, 400);

      const removeResponse = await client.request<{ removed: boolean; scheduleId: string }>(
        `/timers/${encodeURIComponent(scheduleId)}`,
        undefined,
        "DELETE",
      );
      assert.equal(removeResponse.statusCode, 200);
      assert.equal(removeResponse.data.removed, true);
    } finally {
      await started.close();
    }
  } finally {
    await adapters.stop();
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane exposes inbox compact and global gc endpoints", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-gc-home-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");

  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input));
  service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);
  try {
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      const client = new AgentInboxClient({
        kind: "socket",
        socketPath,
        source: "flag",
      });
      const agentResponse = await client.request<{
        agent: { agentId: string };
      }>("/agents", {
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "thread-gc",
        tmuxPaneId: "%55",
        notifyLeaseMs: 200,
      });
      assert.equal(agentResponse.statusCode, 200);
      const agentId = agentResponse.data.agent.agentId;
      const inboxId = (service.getInboxDetailsByAgent(agentId) as { inbox: { inboxId: string } }).inbox.inboxId;
      const oldAckedAt = new Date(Date.now() - (25 * 60 * 60 * 1000)).toISOString();

      store.insertInboxItem({
        itemId: "item-old",
        sourceId: "src-old",
        sourceNativeId: "evt-old",
        eventVariant: "message.created",
        inboxId,
        occurredAt: "2026-04-01T00:00:00Z",
        metadata: {},
        rawPayload: {},
        deliveryHandle: null,
        ackedAt: oldAckedAt,
      });
      store.insertInboxItem({
        itemId: "item-live",
        sourceId: "src-live",
        sourceNativeId: "evt-live",
        eventVariant: "message.created",
        inboxId,
        occurredAt: "2026-04-01T00:00:01Z",
        metadata: {},
        rawPayload: {},
        deliveryHandle: null,
        ackedAt: null,
      });
      (store as unknown as { ensureInboxEntryBackfill(): void }).ensureInboxEntryBackfill();

      const compactResponse = await client.request<{ deleted: number; retentionMs: number }>(
        `/agents/${encodeURIComponent(agentId)}/inbox/compact`,
        {},
      );
      assert.equal(compactResponse.statusCode, 200);
      assert.equal(compactResponse.data.deleted, 1);

      const compactRead = await client.request<{ entries: Array<{ kind: string; item: { itemId: string } }> }>(
        `/agents/${encodeURIComponent(agentId)}/inbox/entries?include_acked=true`,
        undefined,
        "GET",
      );
      assert.equal(compactRead.statusCode, 200);
      assert.equal(compactRead.data.entries.length, 1);

      store.insertInboxItem({
        itemId: "item-old-global",
        sourceId: "src-old-global",
        sourceNativeId: "evt-old-global",
        eventVariant: "message.created",
        inboxId,
        occurredAt: "2026-04-01T00:00:02Z",
        metadata: {},
        rawPayload: {},
        deliveryHandle: null,
        ackedAt: oldAckedAt,
      });
      (store as unknown as { ensureInboxEntryBackfill(): void }).ensureInboxEntryBackfill();

      const gcResponse = await client.request<{ deleted: number; retentionMs: number }>(
        "/gc",
        {},
      );
      assert.equal(gcResponse.statusCode, 200);
      assert.equal(gcResponse.data.deleted, 1);
    } finally {
      await started.close();
    }
  } finally {
    await adapters.stop();
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane can remove agents and gc stale offline agents", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-http-gc-"));
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input));
  service = new AgentInboxService(store, adapters);
  const server = createServer(service);
  await adapters.start();
  await service.start();
  try {
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      const client = new AgentInboxClient({
        kind: "socket",
        socketPath,
        source: "flag",
      });
      const agentResponse = await client.request<{
        agent: { agentId: string };
      }>("/agents", {
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "thread-remove-http",
        tmuxPaneId: "%199",
        notifyLeaseMs: 200,
      });
      const agentId = agentResponse.data.agent.agentId;

      const removeResponse = await client.request<{ removed: boolean }>(
        `/agents/${encodeURIComponent(agentId)}`,
        undefined,
        "DELETE",
      );
      assert.equal(removeResponse.statusCode, 200);
      assert.equal(removeResponse.data.removed, true);

      const stale = service.registerAgent({
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "thread-stale-http",
        tmuxPaneId: "%200",
        notifyLeaseMs: 200,
      });
      const old = new Date(Date.now() - (8 * 24 * 60 * 60 * 1000)).toISOString();
      store.updateAgent(stale.agent.agentId, {
        status: "offline",
        offlineSince: old,
        runtimeKind: stale.agent.runtimeKind,
        runtimeSessionId: stale.agent.runtimeSessionId,
        updatedAt: old,
        lastSeenAt: old,
      });

      const gcResponse = await client.request<{ removedAgents: number } & { deleted?: number }>("/gc", {});
      assert.equal(gcResponse.statusCode, 200);
      assert.equal(gcResponse.data.removedAgents, 1);
    } finally {
      await started.close();
    }
  } finally {
    await adapters.stop();
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane exposes target and agent resume for offline recovery", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-http-resume-"));
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input));
  const terminalDispatcher = new class extends TerminalDispatcher {
    override async probeStatus(): Promise<"available" | "gone" | "unknown"> {
      return "available";
    }
  }(async () => ({ stdout: "", stderr: "" }));
  service = new AgentInboxService(store, adapters, undefined, undefined, undefined, terminalDispatcher);
  const server = createServer(service);
  await adapters.start();
  await service.start();
  try {
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      const client = new AgentInboxClient({ kind: "socket", socketPath, source: "flag" });
      const registered = await client.request<{ agent: { agentId: string } }>("/agents", {
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "thread-http-resume",
        tmuxPaneId: "%950",
        notifyLeaseMs: 200,
      });
      const agentId = registered.data.agent.agentId;
      const target = service.listActivationTargets(agentId)[0];
      const offlineAt = "2026-04-01T00:00:00.000Z";
      store.updateActivationTargetRuntime(target!.targetId, {
        status: "offline",
        offlineSince: offlineAt,
        consecutiveFailures: 2,
        lastError: "probe bug",
        updatedAt: offlineAt,
      });
      store.updateAgent(agentId, {
        status: "offline",
        offlineSince: offlineAt,
        runtimeKind: "codex",
        runtimeSessionId: "thread-http-resume",
        updatedAt: offlineAt,
        lastSeenAt: offlineAt,
      });

      const targetResume = await client.request<{ resumed: boolean; status: string; reason: string }>(
        `/agents/${encodeURIComponent(agentId)}/targets/${encodeURIComponent(target!.targetId)}/resume`,
        {},
      );
      assert.equal(targetResume.statusCode, 200);
      assert.equal(targetResume.data.resumed, true);
      assert.equal(targetResume.data.status, "active");
      assert.equal(targetResume.data.reason, "terminal_available");

      store.updateActivationTargetRuntime(target!.targetId, {
        status: "offline",
        offlineSince: offlineAt,
        consecutiveFailures: 1,
        lastError: "probe bug again",
        updatedAt: offlineAt,
      });
      store.updateAgent(agentId, {
        status: "offline",
        offlineSince: offlineAt,
        runtimeKind: "codex",
        runtimeSessionId: "thread-http-resume",
        updatedAt: offlineAt,
        lastSeenAt: offlineAt,
      });

      const agentResume = await client.request<{ resumed: boolean; agent: { status: string }; targets: Array<{ resumed: boolean }> }>(
        `/agents/${encodeURIComponent(agentId)}/resume`,
        {},
      );
      assert.equal(agentResume.statusCode, 200);
      assert.equal(agentResume.data.resumed, true);
      assert.equal(agentResume.data.agent.status, "active");
      assert.equal(agentResume.data.targets.length, 1);
      assert.equal(agentResume.data.targets[0]?.resumed, true);
    } finally {
      await started.close();
    }
  } finally {
    await adapters.stop();
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane accepts caller-supplied agent ids and rejects conflicting rebinds without force", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-http-agent-id-"));
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const store = await AgentInboxStore.open(dbPath);
  const adapters = new AdapterRegistry(store, async () => ({ appended: 0, deduped: 0 }));
  const service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  try {
    await adapters.start();
    await service.start();
    const server = createServer(service);
    const started = await startControlServer(server, { kind: "socket", socketPath });
    try {
      const client = new AgentInboxClient({ kind: "socket", socketPath, source: "flag" });
      const first = await client.request<{ agent: { agentId: string } }>("/agents", {
        agentId: "agent-http-alpha",
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "thread-http-alpha",
        tmuxPaneId: "%601",
      });
      assert.equal(first.statusCode, 200);
      assert.equal(first.data.agent.agentId, "agent-http-alpha");

      const conflict = await client.request<{ error: string }>("/agents", {
        agentId: "agent-http-alpha",
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "thread-http-alpha-rebound",
        tmuxPaneId: "%602",
      });
      assert.equal(conflict.statusCode, 400);
      assert.match(conflict.data.error, /agent register conflict/);

      const invalidForceRebind = await client.request<{ error: string }>("/agents", {
        agentId: "agent-http-alpha",
        forceRebind: "false",
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "thread-http-alpha-rebound",
        tmuxPaneId: "%602",
      });
      assert.equal(invalidForceRebind.statusCode, 400);
      assert.match(invalidForceRebind.data.error, /expected boolean/);

      const rebound = await client.request<{ terminalTarget: { tmuxPaneId: string | null } }>("/agents", {
        agentId: "agent-http-alpha",
        forceRebind: true,
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "thread-http-alpha-rebound",
        tmuxPaneId: "%602",
      });
      assert.equal(rebound.statusCode, 200);
      assert.equal(rebound.data.terminalTarget.tmuxPaneId, "%602");
    } finally {
      await started.close();
    }
  } finally {
    await adapters.stop();
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane supports webhook-only agent registration and removes stale terminal targets", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-http-webhook-register-"));
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const store = await AgentInboxStore.open(dbPath);
  const adapters = new AdapterRegistry(store, async () => ({ appended: 0, deduped: 0 }));
  const service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  try {
    await adapters.start();
    await service.start();
    const server = createServer(service);
    const started = await startControlServer(server, { kind: "socket", socketPath });
    try {
      const client = new AgentInboxClient({ kind: "socket", socketPath, source: "flag" });
      const terminal = await client.request<{ agent: { agentId: string }; activationChannel: string | null }>("/agents", {
        agentId: "agent-http-webhook",
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "thread-http-webhook-terminal",
        tmuxPaneId: "%178",
      });
      assert.equal(terminal.statusCode, 200);
      assert.equal(terminal.data.activationChannel, "terminal");

      const webhook = await client.request<{
        agent: { agentId: string };
        terminalTarget: null;
        webhookTarget: { url: string; mode: string };
        activationChannel: string | null;
      }>("/agents", {
        agentId: "agent-http-webhook",
        webhook: {
          url: "http://127.0.0.1:9999/activate",
          activationMode: "activation_with_items",
        },
      });
      assert.equal(webhook.statusCode, 200);
      assert.equal(webhook.data.agent.agentId, "agent-http-webhook");
      assert.equal(webhook.data.terminalTarget, null);
      assert.equal(webhook.data.webhookTarget.url, "http://127.0.0.1:9999/activate");
      assert.equal(webhook.data.webhookTarget.mode, "activation_with_items");
      assert.equal(webhook.data.activationChannel, "webhook");

      const targets = service.listActivationTargets("agent-http-webhook");
      assert.equal(targets.length, 1);
      assert.equal(targets[0]?.kind, "webhook");

      const terminalConflict = await client.request<{ error: string }>("/agents", {
        agentId: "agent-http-webhook",
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "thread-http-webhook-terminal-2",
        tmuxPaneId: "%179",
      });
      assert.equal(terminalConflict.statusCode, 400);
      assert.match(terminalConflict.data.error, /already has active webhook target/);
    } finally {
      await started.close();
    }
  } finally {
    await adapters.stop();
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane validates webhook and terminal registration shapes with 400 responses", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "aix-http-reg-val-"));
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const store = await AgentInboxStore.open(dbPath);
  const adapters = new AdapterRegistry(store, async () => ({ appended: 0, deduped: 0 }));
  const service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  try {
    await adapters.start();
    await service.start();
    const server = createServer(service);
    const started = await startControlServer(server, { kind: "socket", socketPath });
    try {
      const client = new AgentInboxClient({ kind: "socket", socketPath, source: "flag" });

      const missingMode = await client.request<{ error: string }>("/agents", {});
      assert.equal(missingMode.statusCode, 400);
      assert.match(missingMode.data.error, /must match exactly one schema in oneOf/);

      const invalidBackend = await client.request<{ error: string }>("/agents", {
        backend: "ssh",
      });
      assert.equal(invalidBackend.statusCode, 400);
      assert.match(invalidBackend.data.error, /must be equal to one of the allowed values/);

      const invalidActivationMode = await client.request<{ error: string }>("/agents", {
        agentId: "agent-http-invalid-webhook",
        webhook: {
          url: "http://127.0.0.1:9999/activate",
          activationMode: "both",
        },
      });
      assert.equal(invalidActivationMode.statusCode, 400);
      assert.match(invalidActivationMode.data.error, /must be equal to one of the allowed values/);
    } finally {
      await started.close();
    }
  } finally {
    await adapters.stop();
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane accepts remote_source registration", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-remote-src-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const moduleDir = path.join(homeDir, "source-modules");
  fs.mkdirSync(moduleDir, { recursive: true });
  fs.writeFileSync(
    path.join(moduleDir, "demo.mjs"),
    `export default {
  id: "demo.control",
  validateConfig() {},
  buildManagedSourceSpec() {
    return {
      endpoint: "https://example.com",
      mode: "poll",
      poll_config: {
        interval_secs: 30,
        extract_items_pointer: "",
        checkpoint_strategy: { type: "item_key", item_key_pointer: "/id", seen_window: 32 }
      }
    };
  },
  mapRawEvent(raw) {
    if (!raw.id) return null;
    return { sourceNativeId: String(raw.id), eventVariant: "demo.event", metadata: {}, rawPayload: raw };
  }
};`,
    "utf8",
  );

  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input), {
    homeDir,
    remoteSourceClient: new FakeRemoteSourceClient(),
  });
  service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  try {
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      const client = new AgentInboxClient({
        kind: "socket",
        socketPath,
        source: "flag",
      });
      const host = await client.request<{ hostId: string }>("/hosts", {
        hostType: "remote_source",
        hostKey: "invalid-remote",
        config: {},
      });
      assert.equal(host.statusCode, 200);
      const invalid = await client.request<{ error: string }>("/sources", {
        hostId: host.data.hostId,
        streamKind: "default",
        streamKey: "invalid-remote",
        config: {},
      });
      assert.equal(invalid.statusCode, 400);
      assert.match(invalid.data.error, /remote_source requires config.modulePath/);

      const response = await client.request<{ error: string }>("/sources", {
        hostId: host.data.hostId,
        streamKind: "default",
        streamKey: "remote-demo",
        config: {
          modulePath: "demo.mjs",
          moduleConfig: {},
        },
      });
      assert.equal(response.statusCode, 200);
      const sourceId = (response.data as { sourceId?: string; source?: { sourceId?: string } }).sourceId
        ?? (response.data as { source?: { sourceId?: string } }).source?.sourceId;
      assert.equal(typeof sourceId, "string");

      const details = await client.request<{
        resolvedIdentity: { hostType: string; sourceKind: string; implementationId: string };
        schema: { sourceId: string; hostType: string; sourceKind: string; implementationId: string };
      }>(`/sources/${encodeURIComponent(sourceId!)}`, undefined, "GET");
      assert.equal(details.statusCode, 200);
      assert.deepEqual(details.data.resolvedIdentity, {
        hostType: "remote_source",
        sourceKind: "remote:demo.control",
        implementationId: "demo.control",
      });
      assert.equal(details.data.schema.sourceId, sourceId);
      assert.equal(details.data.schema.sourceKind, "remote:demo.control");

      const schema = await client.request<{
        sourceId: string;
        sourceType: string;
        hostType: string;
        sourceKind: string;
        implementationId: string;
      }>(`/sources/${encodeURIComponent(sourceId!)}/schema`, undefined, "GET");
      assert.equal(schema.statusCode, 200);
      assert.equal(schema.data.sourceId, sourceId);
      assert.equal(schema.data.sourceType, "remote_source");
      assert.equal(schema.data.hostType, "remote_source");
      assert.equal(schema.data.sourceKind, "remote:demo.control");
      assert.equal(schema.data.implementationId, "demo.control");

      const removed = await client.request<{ removed: boolean }>(`/sources/${encodeURIComponent(sourceId!)}`, undefined, "DELETE");
      assert.equal(removed.statusCode, 200);
      assert.equal(removed.data.removed, true);
    } finally {
      await started.close();
    }
  } finally {
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane source details degrade when remote_source resolution fails but instance schema reports an error", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-remote-resolve-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const moduleDir = path.join(homeDir, "source-modules");
  fs.mkdirSync(moduleDir, { recursive: true });

  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input), {
    homeDir,
    remoteSourceClient: new FakeRemoteSourceClient(),
  });
  service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  try {
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      const client = new AgentInboxClient({
        kind: "socket",
        socketPath,
        source: "flag",
      });

      const sourceId = "src_missing_profile";
      store.insertSource({
        sourceId,
        hostId: "hst_missing_profile",
        streamKind: "default",
        streamKey: "resolve-demo",
        sourceType: "remote_source",
        sourceKey: "resolve-demo",
        configRef: null,
        config: {
          modulePath: "missing.mjs",
          moduleConfig: {},
        },
        status: "active",
        checkpoint: null,
        createdAt: "2026-04-13T00:00:00.000Z",
        updatedAt: "2026-04-13T00:00:00.000Z",
      });

      const details = await client.request<{
        source: { sourceId: string };
        resolvedIdentity: null;
        resolutionError: string;
        schema: { sourceType: string };
      }>(`/sources/${encodeURIComponent(sourceId)}`, undefined, "GET");
      assert.equal(details.statusCode, 200);
      assert.equal(details.data.source.sourceId, sourceId);
      assert.equal(details.data.resolvedIdentity, null);
      assert.match(details.data.resolutionError, /remote_source module not found/);
      assert.equal(details.data.schema.sourceType, "remote_source");

      const schema = await client.request<{ error: string }>(`/sources/${encodeURIComponent(sourceId)}/schema`, undefined, "GET");
      assert.equal(schema.statusCode, 400);
      assert.match(schema.data.error, /remote_source module not found/);
    } finally {
      await started.close();
    }
  } finally {
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane groups GitHub streams under one host", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-host-stream-grouping-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input), {
    homeDir,
    remoteSourceClient: new FakeRemoteSourceClient(),
  });
  service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  try {
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      const client = new AgentInboxClient({ kind: "socket", socketPath, source: "flag" });

      const host = await client.request<{ hostId: string }>("/hosts", {
        hostType: "github",
        hostKey: "uxcAuth:github-default",
        config: { uxcAuth: "github-default" },
      });
      assert.equal(host.statusCode, 200);
      const repoEvents = await client.request<{ hostId: string; sourceId: string }>("/sources", {
        hostId: host.data.hostId,
        streamKind: "repo_events",
        streamKey: "holon-run/agentinbox",
        config: { owner: "holon-run", repo: "agentinbox", uxcAuth: "github-default" },
      });
      const ciRuns = await client.request<{ hostId: string; sourceId: string }>("/sources", {
        hostId: host.data.hostId,
        streamKind: "ci_runs",
        streamKey: "holon-run/agentinbox",
        config: { owner: "holon-run", repo: "agentinbox", uxcAuth: "github-default" },
      });

      assert.equal(repoEvents.statusCode, 200);
      assert.equal(ciRuns.statusCode, 200);
      assert.equal(repoEvents.data.hostId, ciRuns.data.hostId);

      const hosts = await client.request<{ hosts: Array<{ hostId: string; hostType: string }> }>("/hosts", undefined, "GET");
      assert.equal(hosts.statusCode, 200);
      assert.equal(hosts.data.hosts.filter((host) => host.hostType === "github").length, 1);

      const hostDetails = await client.request<{ host: { hostId: string; hostType: string }; streams: Array<{ sourceId: string; streamKind: string }> }>(
        `/hosts/${encodeURIComponent(repoEvents.data.hostId)}`,
        undefined,
        "GET",
      );
      assert.equal(hostDetails.statusCode, 200);
      assert.equal(hostDetails.data.host.hostType, "github");
      assert.deepEqual(
        hostDetails.data.streams.map((stream) => stream.streamKind).sort(),
        ["ci_runs", "repo_events"],
      );
    } finally {
      await started.close();
    }
  } finally {
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane creates streams under explicit hosts", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-host-stream-create-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input), {
    homeDir,
    remoteSourceClient: new FakeRemoteSourceClient(),
  });
  service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  try {
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      const client = new AgentInboxClient({ kind: "socket", socketPath, source: "flag" });
      const host = await client.request<{ hostId: string; hostType: string }>("/hosts", {
        hostType: "local_event",
        hostKey: "local-default",
        config: {},
      });
      assert.equal(host.statusCode, 200);

      const stream = await client.request<{ sourceId: string; hostId: string; streamKind: string }>(
        "/streams",
        {
          hostId: host.data.hostId,
          streamKind: "events",
          streamKey: "local-default",
          config: {},
        },
      );
      assert.equal(stream.statusCode, 200);
      assert.equal(stream.data.hostId, host.data.hostId);
      assert.equal(stream.data.streamKind, "events");

      const listed = await client.request<{ streams: Array<{ sourceId: string; hostId: string }> }>("/streams", undefined, "GET");
      assert.equal(listed.statusCode, 200);
      assert.equal(listed.data.streams.some((candidate) => candidate.sourceId === stream.data.sourceId && candidate.hostId === host.data.hostId), true);
    } finally {
      await started.close();
    }
  } finally {
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane allows the same GitHub stream key under different hosts", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "aib-host-dups-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input), {
    homeDir,
    remoteSourceClient: new FakeRemoteSourceClient(),
  });
  service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  try {
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      const client = new AgentInboxClient({ kind: "socket", socketPath, source: "flag" });
      const hostA = await client.request<{ hostId: string }>("/hosts", {
        hostType: "github",
        hostKey: "uxcAuth:github-a",
        config: { uxcAuth: "github-a" },
      });
      const hostB = await client.request<{ hostId: string }>("/hosts", {
        hostType: "github",
        hostKey: "uxcAuth:github-b",
        config: { uxcAuth: "github-b" },
      });

      assert.equal(hostA.statusCode, 200);
      assert.equal(hostB.statusCode, 200);
      assert.notEqual(hostA.data.hostId, hostB.data.hostId);

      const streamA = await client.request<{ sourceId: string; hostId: string; streamKind: string }>(
        "/streams",
        {
          hostId: hostA.data.hostId,
          streamKind: "repo_events",
          streamKey: "holon-run/agentinbox",
          config: { owner: "holon-run", repo: "agentinbox", uxcAuth: "github-a" },
        },
      );
      const streamB = await client.request<{ sourceId: string; hostId: string; streamKind: string }>(
        "/streams",
        {
          hostId: hostB.data.hostId,
          streamKind: "repo_events",
          streamKey: "holon-run/agentinbox",
          config: { owner: "holon-run", repo: "agentinbox", uxcAuth: "github-b" },
        },
      );

      assert.equal(streamA.statusCode, 200);
      assert.equal(streamB.statusCode, 200);
      assert.notEqual(streamA.data.sourceId, streamB.data.sourceId);
      assert.equal(streamA.data.hostId, hostA.data.hostId);
      assert.equal(streamB.data.hostId, hostB.data.hostId);
    } finally {
      await started.close();
    }
  } finally {
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane source remove accepts with_subscriptions for explicit cascade cleanup", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-control-plane-remove-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input), {
    homeDir,
    remoteSourceClient: new FakeRemoteSourceClient(),
  });
  service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  try {
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      const client = new AgentInboxClient({
        kind: "socket",
        socketPath,
        source: "flag",
      });
      const host = await client.request<{ hostId: string }>("/hosts", {
        hostType: "local_event",
        hostKey: "control-plane-remove-cascade",
        config: {},
      });
      assert.equal(host.statusCode, 200);
      const source = await client.request<{ sourceId: string }>("/sources", {
        hostId: host.data.hostId,
        streamKind: "events",
        streamKey: "control-plane-remove-cascade",
        config: {},
      });
      const registered = await client.request<{ agent: { agentId: string } }>("/agents", {
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "control-plane-remove-cascade-thread",
        tmuxPaneId: "%320",
      });
      const subscription = await client.request<{ subscriptions: Array<{ subscriptionId: string }> }>("/subscriptions", {
        agentId: registered.data.agent.agentId,
        sourceId: source.data.sourceId,
      });

      const removed = await client.request<{
        removed: boolean;
        sourceId: string;
        removedSubscriptions: number;
        pausedSource: boolean;
      }>(`/sources/${encodeURIComponent(source.data.sourceId)}?with_subscriptions=true`, undefined, "DELETE");

      assert.equal(removed.statusCode, 200);
      assert.equal(removed.data.removed, true);
      assert.equal(removed.data.sourceId, source.data.sourceId);
      assert.equal(removed.data.removedSubscriptions, 1);
      assert.equal(removed.data.pausedSource, false);

      const missingSubscription = await client.request(
        `/subscriptions/${encodeURIComponent(subscription.data.subscriptions[0]?.subscriptionId ?? "")}`,
        undefined,
        "GET",
      );
      assert.equal(missingSubscription.statusCode, 404);
    } finally {
      await started.close();
    }
  } finally {
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("control plane source remove rejects invalid with_subscriptions query values", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "aix-rm-invalid-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");
  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input), {
    homeDir,
    remoteSourceClient: new FakeRemoteSourceClient(),
  });
  service = new AgentInboxService(store, adapters, undefined, undefined, undefined, new TerminalDispatcher(async () => ({
    stdout: "",
    stderr: "",
  })));
  const server = createServer(service);

  try {
    const started = await startControlServer(server, {
      kind: "socket",
      socketPath,
    });
    try {
      const client = new AgentInboxClient({
        kind: "socket",
        socketPath,
        source: "flag",
      });
      const host = await client.request<{ hostId: string }>("/hosts", {
        hostType: "local_event",
        hostKey: "control-plane-remove-invalid",
        config: {},
      });
      assert.equal(host.statusCode, 200);
      const source = await client.request<{ sourceId: string }>("/sources", {
        hostId: host.data.hostId,
        streamKind: "events",
        streamKey: "control-plane-remove-invalid",
        config: {},
      });

      const invalid = await client.request(
        `/sources/${encodeURIComponent(source.data.sourceId)}?with_subscriptions=yes`,
        undefined,
        "DELETE",
      );
      assert.equal(invalid.statusCode, 400);
    } finally {
      await started.close();
    }
  } finally {
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("inbox items route reads raw items for an addressed entry", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentinbox-http-raw-items-"));
  const socketPath = path.join(homeDir, "agentinbox.sock");
  const dbPath = path.join(homeDir, "agentinbox.sqlite");

  const store = await AgentInboxStore.open(dbPath);
  let service: AgentInboxService;
  const adapters = new AdapterRegistry(store, async (input) => service.appendSourceEvent(input), {
    homeDir,
    remoteSourceClient: new FakeRemoteSourceClient(),
    githubCallClient: new FakeGithubCallClient(),
  });
  service = new AgentInboxService(store, adapters);
  const server = createServer(service);

  try {
    await adapters.start();
    await service.start();
    const started = await startControlServer(server, { kind: "socket", socketPath });
    try {
      const client = new AgentInboxClient({ kind: "socket", socketPath, source: "flag" });
      const agent = await client.request<{ agent: { agentId: string } }>("/agents", {
        backend: "tmux",
        runtimeKind: "codex",
        runtimeSessionId: "thread-http-raw-items",
        tmuxPaneId: "%902",
      });
      assert.equal(agent.statusCode, 200);
      const agentId = agent.data.agent.agentId;
      const agentPath = `/agents/${encodeURIComponent(agentId)}`;

      const sent = await client.request(`${agentPath}/inbox/items`, {
        message: "raw item body",
        sender: "integration-test",
      });
      assert.equal(sent.statusCode, 200);

      const entries = await client.request<{
        entries: Array<{ entryId: string; kind: string; itemIds: string[] }>;
      }>(`${agentPath}/inbox/entries`, undefined, "GET");
      assert.equal(entries.statusCode, 200);
      const entry = entries.data.entries[0];
      assert.ok(entry);
      assert.equal(entry.kind, "item");
      assert.equal(entry.itemIds.length, 1);
      const itemId = entry.itemIds[0]!;

      const byEntry = await client.request<{
        agentId: string;
        items: Array<{ itemId: string; rawPayload: Record<string, unknown> }>;
      }>(
        `${agentPath}/inbox/items?entry_id=${encodeURIComponent(entry.entryId)}`,
        undefined,
        "GET",
      );
      assert.equal(byEntry.statusCode, 200);
      assert.equal(byEntry.data.agentId, agentId);
      assert.equal(byEntry.data.items.length, 1);
      assert.equal(byEntry.data.items[0]?.itemId, itemId);
      assert.equal(byEntry.data.items[0]?.rawPayload.message, "raw item body");

      const byId = await client.request<{ items: Array<{ itemId: string }> }>(
        `${agentPath}/inbox/items?item_ids=${encodeURIComponent(itemId)}`,
        undefined,
        "GET",
      );
      assert.equal(byId.statusCode, 200);
      assert.deepEqual(byId.data.items.map((item) => item.itemId), [itemId]);

      const missing = await client.request<{ error: string }>(
        `${agentPath}/inbox/items?item_ids=itm_missing`,
        undefined,
        "GET",
      );
      assert.equal(missing.statusCode, 404);
      assert.match(missing.data.error, /unknown inbox item/);

      const mixedQuery = await client.request<{ error: string }>(
        `${agentPath}/inbox/items?entry_id=${encodeURIComponent(entry.entryId)}&item_ids=${encodeURIComponent(itemId)}`,
        undefined,
        "GET",
      );
      assert.equal(mixedQuery.statusCode, 400);

      // A raw item id is not an entry id: the body route must reject it as a client error.
      const wrongEntry = await client.request<{ error: string }>(
        `${agentPath}/inbox/entries/${encodeURIComponent(itemId)}/body`,
        undefined,
        "GET",
      );
      assert.equal(wrongEntry.statusCode, 400);
      assert.match(wrongEntry.data.error, /invalid inbox entry id/);
    } finally {
      await started.close();
    }
  } finally {
    await service.stop();
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

async function waitFor<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
