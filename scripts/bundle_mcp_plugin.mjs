import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SUPPORTED_PLUGINS = new Set(["email", "feishu", "github", "ntfy", "telegram"]);
const SHEBANG = "#!/usr/bin/env node\n";
const CHECKSUM_LINE_RE = /^([0-9a-f]{64})  ([^\s/\\]+)$/;

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, "..");

export function assertSupportedPlugin(plugin) {
  if (!SUPPORTED_PLUGINS.has(plugin)) {
    throw new Error(`Unsupported plugin "${plugin}". Expected one of: ${[...SUPPORTED_PLUGINS].join(", ")}`);
  }
}

export function readPluginManifest(plugin, repoRoot = REPO_ROOT) {
  assertSupportedPlugin(plugin);
  const workspaceRel = `plugins/${plugin}-mcp`;
  const workspaceDir = join(repoRoot, workspaceRel);
  const pkgPath = join(workspaceDir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  assert.equal(typeof pkg.name, "string", `${pkgPath}: missing package name`);
  assert.equal(typeof pkg.version, "string", `${pkgPath}: missing package version`);
  const binName = `agentinbox-${plugin}-mcp`;
  assert.ok(pkg.bin && typeof pkg.bin[binName] === "string", `${pkgPath}: missing bin.${binName}`);
  return {
    plugin,
    workspaceRel,
    workspaceDir,
    name: pkg.name,
    version: pkg.version,
    binName,
    bundleName: `${binName}-v${pkg.version}.cjs`,
    checksumName: `${binName}-v${pkg.version}.cjs.sha256`,
  };
}

export function sha256File(filePath) {
  const stat = lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Expected a regular non-symlink file: ${filePath}`);
  }
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function formatChecksumFile(sha256, filename) {
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error(`Invalid SHA-256 digest: ${sha256}`);
  }
  if (!filename || filename.includes("/") || filename.includes("\\") || /\s/.test(filename)) {
    throw new Error(`Invalid checksum filename: ${filename}`);
  }
  return `${sha256}  ${filename}\n`;
}

export function parseChecksumFile(content) {
  const lines = content.replace(/\r\n/g, "\n").trim().split("\n").filter(Boolean);
  if (lines.length !== 1) {
    throw new Error(`Expected exactly one checksum line, found ${lines.length}`);
  }
  const match = CHECKSUM_LINE_RE.exec(lines[0]);
  if (!match) {
    throw new Error(`Invalid SHA-256 checksum line: ${lines[0]}`);
  }
  return { sha256: match[1], filename: match[2] };
}

export function verifyBundleChecksum(bundlePath, checksumPath) {
  const resolvedBundle = resolve(bundlePath);
  const resolvedChecksum = resolve(checksumPath);
  const expected = parseChecksumFile(readFileSync(resolvedChecksum, "utf8"));
  const actualFilename = basename(resolvedBundle);
  if (expected.filename !== actualFilename) {
    throw new Error(`Checksum filename mismatch: expected "${expected.filename}", got "${actualFilename}"`);
  }
  const actualSha256 = sha256File(resolvedBundle);
  if (actualSha256 !== expected.sha256) {
    throw new Error(`SHA-256 mismatch for ${actualFilename}: expected ${expected.sha256}, got ${actualSha256}`);
  }
  return { bundlePath: resolvedBundle, checksumPath: resolvedChecksum, filename: actualFilename, sha256: actualSha256 };
}

function loadEsbuild(workspaceDir, repoRoot) {
  for (const base of [join(workspaceDir, "package.json"), join(repoRoot, "package.json")]) {
    try {
      const req = createRequire(base);
      return req("esbuild");
    } catch {
      // Fall through to the next resolution base.
    }
  }
  throw new Error(
    `Cannot resolve "esbuild" from ${workspaceDir} or ${repoRoot}. Install workspace devDependencies first.`,
  );
}

export async function bundlePlugin(plugin, outputDir, options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const skipTypecheck = options.skipTypecheck ?? false;
  const manifest = readPluginManifest(plugin, repoRoot);

  if (!skipTypecheck) {
    const build = spawnSync("npm", ["run", "build", "--workspace", manifest.workspaceRel], {
      cwd: repoRoot,
      stdio: "inherit",
    });
    if (build.error) throw build.error;
    if (build.status !== 0) {
      throw new Error(`TypeScript build failed for ${manifest.workspaceRel} (exit ${build.status})`);
    }
  }

  const esbuild = loadEsbuild(manifest.workspaceDir, repoRoot);
  const outDir = resolve(outputDir);
  mkdirSync(outDir, { recursive: true });
  const bundlePath = join(outDir, manifest.bundleName);
  const checksumPath = join(outDir, manifest.checksumName);

  const result = await esbuild.build({
    absWorkingDir: repoRoot,
    entryPoints: [`${manifest.workspaceRel}/src/server.ts`],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    sourcemap: false,
    minify: false,
    legalComments: "eof",
    outfile: bundlePath,
  });

  if (result.errors && result.errors.length > 0) {
    throw new Error(`esbuild reported ${result.errors.length} error(s) for ${manifest.workspaceRel}`);
  }

  const raw = readFileSync(bundlePath, "utf8");
  if (!raw.startsWith(SHEBANG)) {
    writeFileSync(bundlePath, `${SHEBANG}${raw}`, "utf8");
  }
  chmodSync(bundlePath, 0o755);

  const sha256 = sha256File(bundlePath);
  writeFileSync(checksumPath, formatChecksumFile(sha256, manifest.bundleName), "utf8");

  return {
    ...manifest,
    bundlePath,
    checksumPath,
    sha256,
    warnings: result.warnings ?? [],
  };
}

async function main(argv) {
  if (argv[0] === "--verify") {
    const [, bundlePath, checksumPath, ...extra] = argv;
    if (!bundlePath || !checksumPath || extra.length > 0) {
      console.error("usage: node scripts/bundle_mcp_plugin.mjs --verify <bundle.cjs> <bundle.cjs.sha256>");
      process.exit(2);
    }
    const verified = verifyBundleChecksum(bundlePath, checksumPath);
    console.log(`${verified.filename}: SHA-256 OK (${verified.sha256})`);
    return;
  }

  const positional = [];
  let runSmoke = false;
  let skipTypecheck = false;
  let printJson = false;
  for (const arg of argv) {
    if (arg === "--smoke") runSmoke = true;
    else if (arg === "--skip-typecheck") skipTypecheck = true;
    else if (arg === "--json") printJson = true;
    else if (arg.startsWith("-")) {
      console.error(`Unknown option: ${arg}`);
      process.exit(2);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length !== 2 || !SUPPORTED_PLUGINS.has(positional[0])) {
    console.error(
      "usage: node scripts/bundle_mcp_plugin.mjs <email|feishu|github|ntfy|telegram> <output-directory> [--smoke] [--skip-typecheck] [--json]",
    );
    process.exit(2);
  }

  const [plugin, outputDir] = positional;
  const artifact = await bundlePlugin(plugin, outputDir, { skipTypecheck });

  if (runSmoke) {
    const smoke = spawnSync(
      process.execPath,
      [join(SCRIPT_DIR, "mcp_plugin_smoke.mjs"), "--bundle", plugin, artifact.bundlePath, "--sha256", artifact.checksumPath],
      { cwd: REPO_ROOT, stdio: "inherit" },
    );
    if (smoke.error) throw smoke.error;
    if (smoke.status !== 0) {
      process.exit(smoke.status ?? 1);
    }
  }

  if (printJson) {
    console.log(
      JSON.stringify({
        plugin: artifact.plugin,
        name: artifact.name,
        version: artifact.version,
        bundleName: artifact.bundleName,
        bundlePath: artifact.bundlePath,
        checksumName: artifact.checksumName,
        checksumPath: artifact.checksumPath,
        sha256: artifact.sha256,
      }),
    );
  } else {
    console.log(`${artifact.bundleName}: bundled (${artifact.sha256})`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
