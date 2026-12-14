import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const [plugin, archive, ...rest] = process.argv.slice(2);
assert.ok(/^(email|feishu|github|ntfy|telegram)$/.test(plugin) && archive && !rest.length,
  "usage: node scripts/mcp_plugin_smoke.mjs <email|feishu|github|ntfy|telegram> <tarball>");
const tarball = resolve(archive);
const name = `@holon-run/agentinbox-plugin-${plugin}`;
const bin = `agentinbox-${plugin}-mcp`;
const cwd = mkdtempSync(join(realpathSync(tmpdir()), "agentinbox-mcp-smoke-"));

try {
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const fromRepo = relative(repo, cwd);
  assert.ok(isAbsolute(fromRepo) || fromRepo.startsWith(`..${sep}`),
    "Set TMPDIR to a directory outside the checkout for the smoke install");

  // Don't inherit provider credentials, npm config, NODE_PATH, or NODE_OPTIONS.
  // The ntfy plugin exposes its publish tool only under an explicit host policy,
  // and handshake smoke tests must never contact a real server.
  const pluginEnv = plugin === "ntfy"
    ? { NTFY_BASE_URL: "https://ntfy.invalid", NTFY_TOPICS: "smoke",
        NTFY_PUBLISH_POLICY: '{"tools":["publish_message"],"topics":["smoke"]}' }
    : {};
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: cwd, ...pluginEnv };
  writeFileSync(join(cwd, "package.json"), '{"name":"mcp-smoke","private":true}\n');
  const install = spawnSync("npm", [
    "install", "--engine-strict", "--omit=dev", "--no-audit", "--no-fund",
    "--registry=https://registry.npmjs.org", tarball,
  ], { cwd, env, stdio: "inherit", timeout: 120_000 });
  if (install.error) throw install.error;
  assert.equal(install.status, 0, `npm install failed for ${tarball}`);

  const modules = join(cwd, "node_modules");
  const installed = join(modules, name);
  const pkg = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
  assert.equal(pkg.name, name);
  assert.equal(pkg.bin?.[bin], "dist/src/server.js");
  assert.equal(realpathSync(installed), installed);
  const executable = join(modules, ".bin", bin);
  assert.equal(realpathSync(executable), join(installed, pkg.bin[bin]));

  const protocolVersion = "2025-11-25";
  const requests = [
    { id: 1, method: "initialize", params: {
      protocolVersion, capabilities: {}, clientInfo: { name: "pack-smoke", version: "1.0.0" },
    } },
    { method: "notifications/initialized" },
    { id: 2, method: "events/list" },
    { id: 3, method: "tools/list" },
  ];
  const probe = spawnSync(executable, {
    cwd, env, encoding: "utf8", timeout: 10_000,
    input: requests.map((request) => JSON.stringify({ jsonrpc: "2.0", ...request })).join("\n") + "\n",
  });
  if (probe.error) throw probe.error;
  assert.equal(probe.status, 0, probe.stderr);
  const replies = new Map();
  for (const line of probe.stdout.trim().split("\n")) {
    const reply = JSON.parse(line);
    assert.equal(reply.jsonrpc, "2.0");
    assert.ok(!replies.has(reply.id), `duplicate response id ${reply.id}`);
    assert.ok(reply.result && !reply.error, line);
    replies.set(reply.id, reply.result);
  }
  assert.equal(replies.size, 3);
  const initialize = replies.get(1);
  assert.equal(initialize?.protocolVersion, protocolVersion);
  assert.equal(initialize?.serverInfo?.name, bin);
  assert.ok(initialize?.capabilities?.extensions?.["io.modelcontextprotocol/events"]);
  const events = replies.get(2);
  assert.equal(events?.resultType, "complete");
  assert.ok(Array.isArray(events?.events) && events.events.length > 0, "missing event descriptors");
  const tools = replies.get(3)?.tools;
  assert.ok(Array.isArray(tools) && tools.length > 0, "missing tool descriptors");
  console.log(`${name}@${pkg.version}: installed bin, initialize, events/list, and tools/list OK`);
} finally {
  rmSync(cwd, { force: true, recursive: true });
}
