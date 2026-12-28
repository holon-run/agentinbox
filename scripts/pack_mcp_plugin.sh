#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 2 || ! "$1" =~ ^(email|feed|feishu|gitea|github|ntfy|telegram|wecom)$ ]]; then
  echo "usage: $0 <email|feed|feishu|gitea|github|ntfy|telegram|wecom> <output-directory>" >&2
  exit 2
fi

plugin="$1"
mkdir -p "$2"
out="$(cd "$2" && pwd -P)"
cd "$(dirname "$0")/.."
workspace="plugins/$plugin-mcp"
pack_meta="$out/$plugin.pack.json"
npm run build --workspace "$workspace"
# Include the common license in the publishable output, not the source tree.
cp LICENSE "$workspace/dist/src/LICENSE"
npm pack --workspace "$workspace" --pack-destination "$out" --json > "$pack_meta"
file="$(node -e '
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const path = require("node:path");
  const [plugin, pkgPath, metaPath, outDir] = process.argv.slice(1);
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const expectedName = `@holon-run/agentinbox-plugin-${plugin}`;
  assert.equal(pkg.name, expectedName, `unexpected workspace package name in ${pkgPath}: ${pkg.name}`);
  assert.ok(typeof pkg.version === "string" && pkg.version.length > 0, `missing version in ${pkgPath}`);
  const entries = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  assert.ok(Array.isArray(entries) && entries.length === 1, `expected exactly 1 pack entry in ${metaPath}`);
  const [entry] = entries;
  assert.equal(entry?.name, expectedName, `pack metadata name mismatch in ${metaPath}`);
  assert.equal(entry?.version, pkg.version, `pack metadata version mismatch in ${metaPath}`);
  assert.ok(
    typeof entry?.filename === "string" && entry.filename.length > 0 && path.basename(entry.filename) === entry.filename,
    `invalid pack metadata filename in ${metaPath}: ${entry?.filename}`,
  );
  const tarball = path.join(outDir, entry.filename);
  const stat = fs.statSync(tarball);
  assert.ok(stat.isFile() && stat.size > 0, `packed tarball missing or empty: ${tarball}`);
  if (typeof entry.size === "number") {
    assert.equal(stat.size, entry.size, `packed tarball size mismatch for ${tarball}`);
  }
  process.stdout.write(entry.filename);
' "$plugin" "$workspace/package.json" "$pack_meta" "$out")"
node scripts/mcp_plugin_smoke.mjs "$plugin" "$out/$file"
