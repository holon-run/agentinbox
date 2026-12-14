#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 2 || ! "$1" =~ ^(email|feishu|github|ntfy|telegram)$ ]]; then
  echo "usage: $0 <email|feishu|github|ntfy|telegram> <output-directory>" >&2
  exit 2
fi

plugin="$1"
mkdir -p "$2"
out="$(cd "$2" && pwd -P)"
cd "$(dirname "$0")/.."
workspace="plugins/$plugin-mcp"
npm run build --workspace "$workspace"
# Include the common license in the publishable output, not the source tree.
cp LICENSE "$workspace/dist/src/LICENSE"
npm pack --workspace "$workspace" --pack-destination "$out" --json > "$out/pack.json"
file="$(node -p 'require(process.argv[1])[0].filename' "$out/pack.json")"
node scripts/mcp_plugin_smoke.mjs "$plugin" "$out/$file"
