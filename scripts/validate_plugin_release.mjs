import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const RELEASE_PLUGINS = new Set(["github", "email"]);
export const RELEASE_MODES = new Set(["pack-only", "github-release", "npm", "both"]);

const SEMVER_RE =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?$/;

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, "..");

export function validatePluginRelease({
  plugin,
  mode = "pack-only",
  tag = "",
  githubSha = "",
  tagSha = "",
  repoRoot = REPO_ROOT,
}) {
  if (!RELEASE_PLUGINS.has(plugin)) {
    throw new Error(`Unsupported release plugin "${plugin}". Expected one of: ${[...RELEASE_PLUGINS].join(", ")}.`);
  }
  if (!RELEASE_MODES.has(mode)) {
    throw new Error(`Unsupported release mode "${mode}". Expected one of: ${[...RELEASE_MODES].join(", ")}.`);
  }

  const workspace = `plugins/${plugin}-mcp`;
  const pkgPath = join(repoRoot, workspace, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const expectedPackageName = `@holon-run/agentinbox-plugin-${plugin}`;
  if (pkg.name !== expectedPackageName) {
    throw new Error(`${workspace}/package.json name mismatch: expected "${expectedPackageName}", got "${pkg.name}".`);
  }
  const version = pkg.version;
  if (typeof version !== "string" || !SEMVER_RE.test(version)) {
    throw new Error(`${workspace}/package.json has an invalid semver version: "${version}".`);
  }

  const trimmedTag = (tag ?? "").trim();
  const publishNpm = mode === "npm" || mode === "both";
  const publishGithubRelease = mode === "github-release" || mode === "both";

  if ((publishNpm || publishGithubRelease) && !trimmedTag) {
    throw new Error(
      `Publishing (${mode}) requires an existing ${plugin}-mcp-v${version} tag pointing to the target main commit.`,
    );
  }

  if (trimmedTag) {
    const prefix = `${plugin}-mcp-v`;
    if (!trimmedTag.startsWith(prefix)) {
      throw new Error(
        `Tag "${trimmedTag}" does not match selected plugin "${plugin}" (expected prefix "${prefix}").`,
      );
    }
    const tagVersion = trimmedTag.slice(prefix.length);
    if (!SEMVER_RE.test(tagVersion)) {
      throw new Error(
        `Expected a ${prefix}<version> tag with a stable or prerelease semver version; got "${trimmedTag}".`,
      );
    }
    if (tagVersion !== version) {
      throw new Error(
        `Tag version "${tagVersion}" does not match ${workspace}/package.json version "${version}".`,
      );
    }
    if (!tagSha) {
      throw new Error(`Tag "${trimmedTag}" does not resolve to an existing commit; create and push the tag first.`);
    }
    if (!githubSha || tagSha !== githubSha) {
      throw new Error(
        `Tag "${trimmedTag}" (${tagSha}) must point to the exact main commit (${githubSha || "missing"}) that triggered this run.`,
      );
    }
  }

  const isPrerelease = version.includes("-");
  const npmTag = isPrerelease ? "beta" : "latest";
  const binName = `agentinbox-${plugin}-mcp`;

  return {
    plugin,
    mode,
    workspace,
    package_name: expectedPackageName,
    tarball_name: `holon-run-agentinbox-plugin-${plugin}-${version}.tgz`,
    bundle_name: `${binName}-v${version}.cjs`,
    checksum_name: `${binName}-v${version}.cjs.sha256`,
    version,
    tag: trimmedTag,
    npm_tag: npmTag,
    is_prerelease: isPrerelease ? "true" : "false",
    publish_npm: publishNpm ? "true" : "false",
    publish_github_release: publishGithubRelease ? "true" : "false",
  };
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
    const key = arg.slice(2);
    const val = argv[++i];
    if (val === undefined) {
      throw new Error(`Missing value for --${key}`);
    }
    opts[key] = val;
  }
  return opts;
}

function main(argv) {
  const opts = parseArgs(argv);
  const result = validatePluginRelease({
    plugin: opts.plugin ?? "",
    mode: opts.mode ?? "pack-only",
    tag: opts.tag ?? "",
    githubSha: opts["github-sha"] ?? "",
    tagSha: opts["tag-sha"] ?? "",
  });

  if (opts["github-output"]) {
    const lines = Object.entries(result)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
    appendFileSync(opts["github-output"], `${lines}\n`, "utf8");
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
