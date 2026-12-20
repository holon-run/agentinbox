# Plugin releases

Each plugin has its own npm package, version and release tag. The root is a
private workspace and has no Runtime package or root `v*` release.

## Build and test

```sh
npm ci
npm run build
npm test
```

To pack one plugin:

```sh
npm run build --workspace plugins/github-mcp
npm test --workspace plugins/github-mcp
bash scripts/pack_mcp_plugin.sh github ./tmp/plugin-pack
```

Publishing is performed by `.github/workflows/release-plugin.yml` after the
plugin tag and its exact `main` commit have been validated. Do not publish
from a local checkout or push a root release tag. See
[standalone plugin releases](../plugin-releases.md) for the complete release
procedure.
