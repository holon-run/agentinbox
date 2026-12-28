#!/usr/bin/env bash
# Manual first publish for a brand-new AgentInbox MCP plugin npm package.
#
# `release-plugin.yml` publishes later versions through npm trusted publishing.
# A package must exist on npm before its Trusted Publisher entry can be
# configured, so a brand-new package is reserved with a 0.0.0-stage placeholder
# and its first real version is published manually from the packed tarball.
#
# This script only covers a package's first real version. A package that
# already has any other published version must go through the protected
# `release-plugin.yml` workflow instead.
#
# Usage: scripts/first_publish_mcp_plugin.sh <plugin> [--dry-run] [--configure-trust-only]
set -euo pipefail

usage() {
  echo "usage: $0 <email|feed|feishu|gitea|github|ntfy|telegram|wecom> [--dry-run] [--configure-trust-only]" >&2
  exit 2
}

if [[ $# -lt 1 ]]; then
  usage
fi
plugin="$1"
if [[ ! "$plugin" =~ ^(email|feed|feishu|gitea|github|ntfy|telegram|wecom)$ ]]; then
  usage
fi
dry_run=false
configure_trust_only=false
shift
for arg in "$@"; do
  case "$arg" in
    --dry-run)
      dry_run=true
      ;;
    --configure-trust-only)
      configure_trust_only=true
      ;;
    *)
      echo "unknown option: $arg" >&2
      usage
      ;;
  esac
done

REGISTRY="${NPM_REGISTRY:-https://registry.npmjs.org}"
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
cd "$ROOT"

# Test hooks: the release tests stub `curl` and `npm` and stop after the
# registry decision, so no branch can reach a real publish.
CURL_CMD="${FIRST_PUBLISH_CURL:-curl}"
NPM_CMD="${FIRST_PUBLISH_NPM:-npm}"
GIT_CMD="${FIRST_PUBLISH_GIT:-git}"
REGISTRY_ONLY="${FIRST_PUBLISH_REGISTRY_ONLY:-0}"

configure_trusted_publisher() {
  local package="$1"
  echo "==> Configuring npm Trusted Publisher for $package"
  echo "    repository holon-run/agentinbox, workflow release-plugin.yml, environment plugin-release, direct npm publish allowed"
  "$NPM_CMD" trust github "$package" \
    --repo holon-run/agentinbox \
    --file release-plugin.yml \
    --env plugin-release \
    --allow-publish \
    --registry="$REGISTRY" \
    --yes
  echo "==> Trusted Publisher configured for $package"
}

if [[ "$REGISTRY_ONLY" != "1" && -n "$("$GIT_CMD" status --porcelain)" ]]; then
  echo "working tree is dirty; commit or stash changes before publishing" >&2
  exit 1
fi

workspace="plugins/$plugin-mcp"
meta="$(node -e '
  const pkg = require(process.argv[1]);
  const plugin = process.argv[2];
  const expectedName = `@holon-run/agentinbox-plugin-${plugin}`;
  if (pkg.name !== expectedName) {
    throw new Error(`unexpected package name ${pkg.name} (expected ${expectedName})`);
  }
  if (typeof pkg.version !== "string" || pkg.version.length === 0) {
    throw new Error("missing workspace version");
  }
  const bins = Object.keys(pkg.bin ?? {});
  if (bins.length !== 1) {
    throw new Error(`expected exactly one bin entry, got: ${bins.join(", ")}`);
  }
  process.stdout.write(`${pkg.name}\t${pkg.version}\t${bins[0]}`);
' "$ROOT/$workspace/package.json" "$plugin")"
IFS=$'\t' read -r package version package_bin <<<"$meta"

echo "==> First publish: $package@$version ($workspace @ $("$GIT_CMD" rev-parse --short HEAD))"

if [[ "$dry_run" == false ]]; then
  if ! "$NPM_CMD" whoami --registry="$REGISTRY" >/dev/null 2>&1; then
    echo "npm login required: npm login --registry=$REGISTRY" >&2
    exit 1
  fi
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

encoded_package="$(node -p 'encodeURIComponent(process.argv[1])' "$package")"
registry_response="$work/registry.json"
registry_status="$("$CURL_CMD" --silent --show-error --retry 2 --max-time 30 \
  --header 'Accept: application/vnd.npm.install-v1+json' \
  --output "$registry_response" --write-out '%{http_code}' \
  "$REGISTRY/$encoded_package")" || {
  echo "npm registry query failed for $package: $REGISTRY/$encoded_package" >&2
  exit 1
}
case "$registry_status" in
  200)
    state="$(node -e '
      const fs = require("node:fs");
      const [responsePath, packageName, targetVersion] = process.argv.slice(1);
      const pkg = JSON.parse(fs.readFileSync(responsePath, "utf8"));
      if (pkg.name !== packageName || !pkg.versions || typeof pkg.versions !== "object") {
        throw new Error("unexpected npm registry response");
      }
      if (Object.hasOwn(pkg.versions, targetVersion)) {
        console.log("published");
        process.exit(0);
      }
      const otherVersions = Object.keys(pkg.versions).filter(
        (version) => version !== "0.0.0-stage" && version !== targetVersion,
      );
      console.log(otherVersions.length === 0 ? "new-version" : "existing-versions");
    ' "$registry_response" "$package" "$version")"
    ;;
  404)
    state="new-package"
    ;;
  *)
    echo "unexpected npm registry HTTP status for $package: $registry_status" >&2
    exit 1
    ;;
esac
echo "==> Registry state: $state"

if [[ "$REGISTRY_ONLY" == "1" ]]; then
  echo "==> Registry-only check finished: $state"
  exit 0
fi

if [[ "$configure_trust_only" == true ]]; then
  if [[ "$state" == "new-package" ]]; then
    echo "$package is not published on $REGISTRY yet; publish its first version before configuring a Trusted Publisher." >&2
    exit 1
  fi
  if [[ "$dry_run" == true ]]; then
    echo "[dry-run] would configure npm Trusted Publisher for $package with:"
    echo "  npm trust github $package --repo holon-run/agentinbox --file release-plugin.yml --env plugin-release --allow-publish --registry=$REGISTRY --yes"
    exit 0
  fi
  configure_trusted_publisher "$package"
  exit 0
fi

if [[ "$state" == "existing-versions" ]]; then
  echo "$package already has published versions on $REGISTRY; this script only publishes a package's first version." >&2
  echo "Use the protected release-plugin.yml workflow for later versions of $package." >&2
  exit 1
fi

if [[ "$state" == "new-package" ]]; then
  if [[ "$dry_run" == true ]]; then
    echo "[dry-run] would reserve $package with placeholder version 0.0.0-stage"
  else
    placeholder="$work/placeholder"
    mkdir -p "$placeholder"
    cat > "$placeholder/package.json" <<EOF
{
  "name": "$package",
  "version": "0.0.0-stage",
  "stub": true,
  "description": "Temporary package placeholder for staged publishing"
}
EOF
    cat > "$placeholder/README.md" <<EOF
# $package

Temporary package placeholder for staged publishing.
EOF
    echo "==> Reserving $package with placeholder 0.0.0-stage"
    "$NPM_CMD" publish "$placeholder" --registry="$REGISTRY" --ignore-scripts --access public --tag latest
  fi
fi

echo "==> Installing plugin workspace dependencies"
"$NPM_CMD" ci --workspace "$workspace" --include-workspace-root=false --ignore-scripts

echo "==> Running plugin tests"
node scripts/run_plugin_tests.mjs "$plugin"

echo "==> Building, packing, and smoke-testing the tarball"
pack_dir="$work/pack"
bash scripts/pack_mcp_plugin.sh "$plugin" "$pack_dir"
tarball="$pack_dir/holon-run-agentinbox-plugin-$plugin-$version.tgz"
if [[ ! -f "$tarball" ]]; then
  echo "expected tarball missing: $tarball" >&2
  exit 1
fi

if [[ "$state" == "published" ]]; then
  echo "==> $package@$version is already on npm; skipping publish"
elif [[ "$dry_run" == true ]]; then
  echo "[dry-run] would publish $tarball with:"
  echo "  npm publish $tarball --registry=$REGISTRY --ignore-scripts --access public --tag latest"
else
  echo "==> Publishing $package@$version"
  "$NPM_CMD" publish "$tarball" --registry="$REGISTRY" --ignore-scripts --access public --tag latest
fi

if [[ "$dry_run" == true ]]; then
  echo "[dry-run] would configure npm Trusted Publisher for $package with:"
  echo "  npm trust github $package --repo holon-run/agentinbox --file release-plugin.yml --env plugin-release --allow-publish --registry=$REGISTRY --yes"
  echo "==> Dry run finished without publishing or verifying the registry artifact"
  exit 0
fi

echo "==> Waiting for $package@$version to appear on $REGISTRY"
deadline=$((SECONDS + 120))
until [[ "$("$NPM_CMD" view "$package@$version" version --registry="$REGISTRY" 2>/dev/null || true)" == "$version" ]]; do
  if (( SECONDS >= deadline )); then
    echo "timed out waiting for $package@$version on $REGISTRY" >&2
    exit 1
  fi
  sleep 5
done

echo "==> Verifying the published artifact"
verify_dir="$work/verify"
mkdir -p "$verify_dir"
"$NPM_CMD" pack "$package@$version" --registry="$REGISTRY" --pack-destination "$verify_dir" >/dev/null
node scripts/mcp_plugin_smoke.mjs "$plugin" "$verify_dir/holon-run-agentinbox-plugin-$plugin-$version.tgz"
(
  cd "$verify_dir"
  npx --yes --registry="$REGISTRY" --package="$package@$version" -- "$package_bin" < /dev/null
)

if [[ "$state" == "published" ]]; then
  echo "==> $package@$version is already published and verified"
  echo "Skipped npm Trusted Publisher setup because $package already existed on npm; run with --configure-trust-only if the entry still needs to be configured."
  echo "Later versions ship through release-plugin.yml, not this script."
  exit 0
fi

configure_trusted_publisher "$package"

echo "==> $package@$version is published, verified, and configured for trusted publishing"
echo "Later versions ship through release-plugin.yml, not this script."
