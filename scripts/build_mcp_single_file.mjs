import { build } from "esbuild";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [plugin, outputArgument, ...rest] = process.argv.slice(2);
if (!/^(email|github)$/.test(plugin ?? "") || !outputArgument || rest.length) {
  console.error("usage: node scripts/build_mcp_single_file.mjs <email|github> <output-directory>");
  process.exit(2);
}

const repo = fileURLToPath(new URL("../", import.meta.url));
const workspace = join(repo, "plugins", `${plugin}-mcp`);
const pkg = JSON.parse(readFileSync(join(workspace, "package.json"), "utf8"));
if (pkg.name !== `@holon-run/agentinbox-plugin-${plugin}` || typeof pkg.version !== "string" || !pkg.version) {
  throw new Error(`Unexpected workspace package metadata for ${plugin}`);
}
const entry = join(workspace, "dist", "src", "server.js");
if (!existsSync(entry)) {
  throw new Error(`Build ${pkg.name} before bundling: ${entry} is missing`);
}

const outDir = resolve(outputArgument);
mkdirSync(outDir, { recursive: true });
const filename = `agentinbox-${plugin}-mcp-${pkg.version}.js`;
const outfile = join(outDir, filename);

await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  sourcemap: false,
  // Keep third-party notices in the single file instead of emitting extra files.
  legalComments: "inline",
  logLevel: "warning",
});

const source = readFileSync(outfile, "utf8");
if (!source.startsWith("#!/usr/bin/env node\n")) {
  throw new Error(`Bundled ${filename} does not keep the server entry shebang`);
}
chmodSync(outfile, 0o755);

const digest = createHash("sha256").update(readFileSync(outfile)).digest("hex");
const checksumName = `${filename}.sha256`;
writeFileSync(join(outDir, checksumName), `${digest}  ${filename}\n`);
console.log(`${filename}\n${checksumName}\nsha256=${digest}`);
