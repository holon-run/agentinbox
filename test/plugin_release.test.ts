import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

// Node may reparse these TypeScript tests as native ESM when no package-level
// module type is declared, in which case CommonJS's `__dirname` is unavailable.
// The release tests are always launched from the workspace root (and npm
// preserves that location in INIT_CWD), so use the invocation root instead.
const REPO_ROOT = resolve(process.env.INIT_CWD ?? process.cwd());
const VALIDATE_SCRIPT = join(REPO_ROOT, "scripts", "validate_plugin_release.mjs");

// TypeScript compiles `import()` under module: CommonJS into `require()`, which cannot load ESM `.mjs`
// cleanly across all Node versions; use dynamic import via Function to preserve native ESM import().
const dynamicImport = new Function("specifier", "return import(specifier);") as (
  specifier: string,
) => Promise<Record<string, any>>;

async function loadValidator() {
  return dynamicImport(pathToFileURL(VALIDATE_SCRIPT).href);
}

test("all MCP plugin manifests declare standard npm package metadata without esbuild", () => {
  const expected = [
    {
      workspace: "plugins/gitea-mcp",
      name: "@holon-run/agentinbox-plugin-gitea",
      bin: "agentinbox-gitea-mcp",
      version: "0.1.0",
    },
    {
      workspace: "plugins/github-mcp",
      name: "@holon-run/agentinbox-plugin-github",
      bin: "agentinbox-github-mcp",
      version: "0.2.0",
    },
    {
      workspace: "plugins/email-mcp",
      name: "@holon-run/agentinbox-plugin-email",
      bin: "agentinbox-email-mcp",
      version: "0.2.1",
    },
    {
      workspace: "plugins/feishu-mcp",
      name: "@holon-run/agentinbox-plugin-feishu",
      bin: "agentinbox-feishu-mcp",
      version: "0.2.0",
    },
    {
      workspace: "plugins/ntfy-mcp",
      name: "@holon-run/agentinbox-plugin-ntfy",
      bin: "agentinbox-ntfy-mcp",
      version: "0.2.0",
    },
    {
      workspace: "plugins/telegram-mcp",
      name: "@holon-run/agentinbox-plugin-telegram",
      bin: "agentinbox-telegram-mcp",
      version: "0.2.0",
    },
    {
      workspace: "plugins/wecom-mcp",
      name: "@holon-run/agentinbox-plugin-wecom",
      bin: "agentinbox-wecom-mcp",
      version: "0.1.0",
    },
  ];

  for (const item of expected) {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, item.workspace, "package.json"), "utf8"));
    assert.equal(pkg.name, item.name);
    assert.equal(pkg.version, item.version);
    assert.equal(pkg.publishConfig?.access, "public");
    assert.deepEqual(pkg.bin, { [item.bin]: "dist/src/server.js" });
    assert.ok(Array.isArray(pkg.files) && pkg.files.includes("dist/src/"));
    assert.ok(pkg.files.includes("README.md"));
    assert.ok(pkg.files.includes("LICENSE"));
    assert.equal(pkg.dependencies?.esbuild, undefined, `${item.workspace}: must not depend on esbuild`);
    assert.equal(pkg.devDependencies?.esbuild, undefined, `${item.workspace}: must not devDepend on esbuild`);
  }
});

test("release metadata validator enforces plugin, package/bin/version, tag, commit SHA, and npm publish guards", async () => {
  const { validatePluginRelease } = await loadValidator();
  const sha = "f79cfefee633e39596bb0da8134fe04925b3e597";
  const otherSha = "1111111111111111111111111111111111111111";

  // Default pack-only works without a tag for every release plugin.
  const ghPackOnly = validatePluginRelease({ plugin: "github", mode: "pack-only", githubSha: sha });
  assert.equal(ghPackOnly.package_name, "@holon-run/agentinbox-plugin-github");
  assert.equal(ghPackOnly.bin_name, "agentinbox-github-mcp");
  assert.equal(ghPackOnly.version, "0.2.0");
  assert.equal(ghPackOnly.tarball_name, "holon-run-agentinbox-plugin-github-0.2.0.tgz");
  assert.equal(ghPackOnly.publish_npm, "false");
  assert.equal(ghPackOnly.npm_tag, "latest");
  assert.equal("bundle_name" in ghPackOnly, false);
  assert.equal("checksum_name" in ghPackOnly, false);
  assert.equal("publish_github_release" in ghPackOnly, false);

  const emailPackOnly = validatePluginRelease({ plugin: "email", mode: "pack-only", githubSha: sha });
  assert.equal(emailPackOnly.package_name, "@holon-run/agentinbox-plugin-email");
  assert.equal(emailPackOnly.bin_name, "agentinbox-email-mcp");
  assert.equal(emailPackOnly.version, "0.2.1");
  assert.equal(emailPackOnly.tarball_name, "holon-run-agentinbox-plugin-email-0.2.1.tgz");
  assert.equal(emailPackOnly.publish_npm, "false");
  assert.equal(emailPackOnly.npm_tag, "latest");

  const wecomPackOnly = validatePluginRelease({ plugin: "wecom", mode: "pack-only", githubSha: sha });
  assert.equal(wecomPackOnly.tarball_name, "holon-run-agentinbox-plugin-wecom-0.1.0.tgz");
  assert.equal(wecomPackOnly.publish_npm, "false");

  const feishuPackOnly = validatePluginRelease({ plugin: "feishu", mode: "pack-only", githubSha: sha });
  assert.equal(feishuPackOnly.package_name, "@holon-run/agentinbox-plugin-feishu");
  assert.equal(feishuPackOnly.bin_name, "agentinbox-feishu-mcp");
  assert.equal(feishuPackOnly.version, "0.2.0");
  assert.equal(feishuPackOnly.tarball_name, "holon-run-agentinbox-plugin-feishu-0.2.0.tgz");
  assert.equal(feishuPackOnly.publish_npm, "false");
  assert.equal(feishuPackOnly.npm_tag, "latest");
  assert.equal("bundle_name" in feishuPackOnly, false);

  const ntfyPackOnly = validatePluginRelease({ plugin: "ntfy", mode: "pack-only", githubSha: sha });
  assert.equal(ntfyPackOnly.package_name, "@holon-run/agentinbox-plugin-ntfy");
  assert.equal(ntfyPackOnly.bin_name, "agentinbox-ntfy-mcp");
  assert.equal(ntfyPackOnly.version, "0.2.0");
  assert.equal(ntfyPackOnly.tarball_name, "holon-run-agentinbox-plugin-ntfy-0.2.0.tgz");
  assert.equal(ntfyPackOnly.publish_npm, "false");
  assert.equal(ntfyPackOnly.npm_tag, "latest");

  const telegramPackOnly = validatePluginRelease({
    plugin: "telegram",
    mode: "pack-only",
    githubSha: sha,
  });
  assert.equal(telegramPackOnly.package_name, "@holon-run/agentinbox-plugin-telegram");
  assert.equal(telegramPackOnly.bin_name, "agentinbox-telegram-mcp");
  assert.equal(telegramPackOnly.version, "0.2.0");
  assert.equal(telegramPackOnly.tarball_name, "holon-run-agentinbox-plugin-telegram-0.2.0.tgz");
  assert.equal(telegramPackOnly.publish_npm, "false");
  assert.equal(telegramPackOnly.npm_tag, "latest");

  // npm publish mode succeeds only with exact matching tag and commit SHA.
  const ghNpm = validatePluginRelease({
    plugin: "github",
    mode: "npm",
    tag: "github-mcp-v0.2.0",
    githubSha: sha,
    tagSha: sha,
  });
  assert.equal(ghNpm.publish_npm, "true");
  assert.equal(ghNpm.tag, "github-mcp-v0.2.0");

  const emailNpm = validatePluginRelease({
    plugin: "email",
    mode: "npm",
    tag: "email-mcp-v0.2.1",
    githubSha: sha,
    tagSha: sha,
  });
  assert.equal(emailNpm.publish_npm, "true");
  assert.equal(emailNpm.tag, "email-mcp-v0.2.1");

  const feishuNpm = validatePluginRelease({
    plugin: "feishu",
    mode: "npm",
    tag: "feishu-mcp-v0.2.0",
    githubSha: sha,
    tagSha: sha,
  });
  assert.equal(feishuNpm.publish_npm, "true");
  assert.equal(feishuNpm.tag, "feishu-mcp-v0.2.0");
  assert.equal(feishuNpm.tarball_name, "holon-run-agentinbox-plugin-feishu-0.2.0.tgz");

  const ntfyNpm = validatePluginRelease({
    plugin: "ntfy",
    mode: "npm",
    tag: "ntfy-mcp-v0.2.0",
    githubSha: sha,
    tagSha: sha,
  });
  assert.equal(ntfyNpm.publish_npm, "true");
  assert.equal(ntfyNpm.tag, "ntfy-mcp-v0.2.0");

  const telegramNpm = validatePluginRelease({
    plugin: "telegram",
    mode: "npm",
    tag: "telegram-mcp-v0.2.0",
    githubSha: sha,
    tagSha: sha,
  });
  assert.equal(telegramNpm.publish_npm, "true");
  assert.equal(telegramNpm.tag, "telegram-mcp-v0.2.0");

  // Missing tag is rejected in npm publish mode.
  assert.throws(
    () => validatePluginRelease({ plugin: "github", mode: "npm", tag: "", githubSha: sha }),
    /requires an existing github-mcp-v0\.2\.0 tag/,
  );

  // Retired single-file / GitHub Release modes are rejected.
  for (const mode of ["github-release", "both", "auto"]) {
    assert.throws(
      () => validatePluginRelease({ plugin: "github", mode, githubSha: sha }),
      /Unsupported release mode/,
    );
  }

  // Cross-plugin tag prefix mismatch and root v* tags are rejected.
  assert.throws(
    () =>
      validatePluginRelease({
        plugin: "email",
        mode: "npm",
        tag: "github-mcp-v0.2.0",
        githubSha: sha,
        tagSha: sha,
      }),
    /does not match selected plugin "email"/,
  );
  assert.throws(
    () =>
      validatePluginRelease({
        plugin: "github",
        mode: "npm",
        tag: "v1.15.0",
        githubSha: sha,
        tagSha: sha,
      }),
    /does not match selected plugin "github"/,
  );

  // Tag version mismatch against workspace package.json is rejected.
  assert.throws(
    () =>
      validatePluginRelease({
        plugin: "email",
        mode: "pack-only",
        tag: "email-mcp-v0.9.9",
        githubSha: sha,
        tagSha: sha,
      }),
    /does not match plugins\/email-mcp\/package\.json version/,
  );

  // Missing tag commit or commit SHA drift is rejected.
  assert.throws(
    () =>
      validatePluginRelease({
        plugin: "github",
        mode: "npm",
        tag: "github-mcp-v0.2.0",
        githubSha: sha,
        tagSha: "",
      }),
    /does not resolve to an existing commit/,
  );
  assert.throws(
    () =>
      validatePluginRelease({
        plugin: "github",
        mode: "npm",
        tag: "github-mcp-v0.2.0",
        githubSha: sha,
        tagSha: otherSha,
      }),
    /must point to the exact main commit/,
  );

  // Unsupported plugin rejected.
  assert.throws(() => validatePluginRelease({ plugin: "slack", mode: "pack-only" }), /Unsupported release plugin/);

  // Prerelease versions map to beta dist-tag; misconfigured package name or bin is rejected.
  const fakeRepo = mkdtempSync(join(realpathSync(tmpdir()), "agentinbox-validate-test-"));
  try {
    mkdirSync(join(fakeRepo, "plugins", "email-mcp"), { recursive: true });
    writeFileSync(
      join(fakeRepo, "plugins", "email-mcp", "package.json"),
      JSON.stringify({
        name: "@holon-run/agentinbox-plugin-email",
        version: "0.2.0-beta.1",
        bin: { "agentinbox-email-mcp": "dist/src/server.js" },
      }),
      "utf8",
    );
    const prerelease = validatePluginRelease({
      plugin: "email",
      mode: "npm",
      tag: "email-mcp-v0.2.0-beta.1",
      githubSha: sha,
      tagSha: sha,
      repoRoot: fakeRepo,
    });
    assert.equal(prerelease.npm_tag, "beta");
    assert.equal(prerelease.tarball_name, "holon-run-agentinbox-plugin-email-0.2.0-beta.1.tgz");
    assert.equal(prerelease.publish_npm, "true");

    // Missing or wrong bin entrypoint is rejected.
    writeFileSync(
      join(fakeRepo, "plugins", "email-mcp", "package.json"),
      JSON.stringify({
        name: "@holon-run/agentinbox-plugin-email",
        version: "0.2.0-beta.1",
        bin: { "agentinbox-email-mcp": "dist/wrong.js" },
      }),
      "utf8",
    );
    assert.throws(
      () =>
        validatePluginRelease({
          plugin: "email",
          mode: "pack-only",
          githubSha: sha,
          repoRoot: fakeRepo,
        }),
      /bin mismatch/,
    );

    // Wrong package name is rejected.
    writeFileSync(
      join(fakeRepo, "plugins", "email-mcp", "package.json"),
      JSON.stringify({
        name: "@holon-run/wrong-package",
        version: "0.2.0-beta.1",
        bin: { "agentinbox-email-mcp": "dist/src/server.js" },
      }),
      "utf8",
    );
    assert.throws(
      () =>
        validatePluginRelease({
          plugin: "email",
          mode: "pack-only",
          githubSha: sha,
          repoRoot: fakeRepo,
        }),
      /name mismatch/,
    );
  } finally {
    rmSync(fakeRepo, { recursive: true, force: true });
  }
});

test("validate_plugin_release CLI writes GitHub outputs and rejects removed modes", () => {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), "agentinbox-validate-cli-"));
  const outputPath = join(scratch, "github-output.txt");
  try {
    const ok = spawnSync(
      process.execPath,
      [
        VALIDATE_SCRIPT,
        "--plugin",
        "github",
        "--mode",
        "pack-only",
        "--github-sha",
        "f79cfefee633e39596bb0da8134fe04925b3e597",
        "--github-output",
        outputPath,
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.equal(ok.status, 0, ok.stderr);
    const lines = readFileSync(outputPath, "utf8").trim().split("\n");
    assert.ok(lines.includes("package_name=@holon-run/agentinbox-plugin-github"));
    assert.ok(lines.includes("bin_name=agentinbox-github-mcp"));
    assert.ok(lines.includes("tarball_name=holon-run-agentinbox-plugin-github-0.2.0.tgz"));
    assert.ok(lines.includes("publish_npm=false"));
    assert.equal(lines.some((line) => line.startsWith("bundle_name=") || line.startsWith("checksum_name=")), false);

    const bad = spawnSync(
      process.execPath,
      [VALIDATE_SCRIPT, "--plugin", "github", "--mode", "github-release"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /Unsupported release mode/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
