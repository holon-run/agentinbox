#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 2 || ! "$1" =~ ^(email|github)$ ]]; then
  echo "usage: $0 <email|github> <output-directory>" >&2
  exit 2
fi

plugin="$1"
mkdir -p "$2"
out="$(cd "$2" && pwd -P)"
cd "$(dirname "$0")/.."
workspace="plugins/$plugin-mcp"

npm run build --workspace "$workspace"
node scripts/build_mcp_single_file.mjs "$plugin" "$out"

version="$(node -p "require('./$workspace/package.json').version")"
artifact="agentinbox-${plugin}-mcp-${version}.js"
if command -v sha256sum >/dev/null 2>&1; then
  (cd "$out" && sha256sum -c "${artifact}.sha256")
elif command -v shasum >/dev/null 2>&1; then
  (cd "$out" && shasum -a 256 -c "${artifact}.sha256")
else
  echo "sha256sum or shasum is required to verify the release artifact." >&2
  exit 1
fi

node scripts/mcp_plugin_smoke.mjs "$plugin" "$out/$artifact"
