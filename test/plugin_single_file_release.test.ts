import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const REPO_ROOT = resolve(__dirname, "..");
const BUNDLE_SCRIPT = join(REPO_ROOT, "scripts", "bundle_mcp_plugin.mjs");
const SMOKE_SCRIPT = join(REPO_ROOT, "scripts", "mcp_plugin_smoke.mjs");
const VALIDATE_SCRIPT = join(REPO_ROOT, "scripts", "validate_plugin_release.mjs");

// TypeScript compiles `import()` under module: CommonJS into `require()`, which cannot load ESM `.mjs`
// cleanly across all Node versions; use dynamic import via Function to preserve native ESM import().
const dynamicImport = new Function("specifier", "return import(specifier);") as (
  specifier: string,
) => Promise<Record<string, any>>;

async function loadBundler() {
  return dynamicImport(pathToFileURL(BUNDLE_SCRIPT).href);
}

async function loadValidator() {
  return dynamicImport(pathToFileURL(VALIDATE_SCRIPT).href);
}

test("github and email single-file bundles are reproducible, self-contained, checksum-verified, and pass empty-dir smoke", async () => {
  const { bundlePlugin, verifyBundleChecksum, parseChecksumFile } = await loadBundler();
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), "agentinbox-bundle-test-"));

  try {
    for (const plugin of ["github", "email"] as const) {
      const outA = join(scratch, `${plugin}-a`);
      const outB = join(scratch, `${plugin}-b`);

      const first = await bundlePlugin(plugin, outA, { skipTypecheck: true });
      const second = await bundlePlugin(plugin, outB, { skipTypecheck: true });

      assert.equal(first.bundleName, `agentinbox-${plugin}-mcp-v${first.version}.cjs`);
      assert.equal(first.checksumName, `agentinbox-${plugin}-mcp-v${first.version}.cjs.sha256`);

      const bytesA = readFileSync(first.bundlePath);
      const bytesB = readFileSync(second.bundlePath);
      assert.equal(bytesA.equals(bytesB), true, `${plugin}: expected bit-for-bit reproducible bundle`);
      assert.equal(first.sha256, second.sha256, `${plugin}: expected identical SHA-256 across builds`);

      const stat = lstatSync(first.bundlePath);
      assert.equal(stat.isFile(), true);
      assert.equal(stat.isSymbolicLink(), false);
      assert.ok((stat.mode & 0o111) !== 0, `${plugin}: bundle must be executable`);

      const text = bytesA.toString("utf8");
      assert.ok(text.startsWith("#!/usr/bin/env node\n"), `${plugin}: bundle must start with node shebang`);
      assert.equal(text.includes(REPO_ROOT), false, `${plugin}: bundle must not embed absolute repo path`);

      const checksumRaw = readFileSync(first.checksumPath, "utf8");
      assert.equal(checksumRaw, `${first.sha256}  ${first.bundleName}\n`);
      assert.deepEqual(parseChecksumFile(checksumRaw), {
        sha256: first.sha256,
        filename: first.bundleName,
      });

      const verified = verifyBundleChecksum(first.bundlePath, first.checksumPath);
      assert.equal(verified.sha256, first.sha256);

      // CLI --verify path succeeds on untampered bundle.
      const verifyOk = spawnSync(process.execPath, [BUNDLE_SCRIPT, "--verify", first.bundlePath, first.checksumPath], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      });
      assert.equal(verifyOk.status, 0, verifyOk.stderr);
      assert.match(verifyOk.stdout, new RegExp(first.sha256));

      // Tampered bundle fails SHA-256 verification.
      const tampered = join(outA, "tampered.cjs");
      copyFileSync(first.bundlePath, tampered);
      writeFileSync(tampered, `${text}\n// tampered\n`, "utf8");
      assert.throws(() => verifyBundleChecksum(tampered, first.checksumPath), /filename mismatch/i);

      const tamperedSameNameDir = join(scratch, `${plugin}-tampered`);
      mkdirSync(tamperedSameNameDir);
      const tamperedSameName = join(tamperedSameNameDir, first.bundleName);
      writeFileSync(tamperedSameName, `${text}\n// tampered\n`, "utf8");
      assert.throws(() => verifyBundleChecksum(tamperedSameName, first.checksumPath), /SHA-256 mismatch/i);

      // Full empty-directory smoke verification (MCP discovery, initialize, read, replay/resume,
      // outbound, plus bundled imapflow + nodemailer for email).
      const smoke = spawnSync(
        process.execPath,
        [SMOKE_SCRIPT, "--bundle", plugin, first.bundlePath, "--sha256", first.checksumPath],
        { cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000 },
      );
      assert.ifError(smoke.error);
      assert.equal(smoke.status, 0, `${plugin} smoke failed:\nSTDOUT:\n${smoke.stdout}\nSTDERR:\n${smoke.stderr}`);
      assert.match(smoke.stdout, /SHA-256 verified/);
      assert.match(smoke.stdout, /events\/poll replay and resume OK/);
      if (plugin === "email") {
        assert.match(smoke.stdout, /bundled imapflow events\/poll OK/);
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("release metadata validator enforces plugin, version, tag, commit SHA, and publish guards", async () => {
  const { validatePluginRelease } = await loadValidator();
  const sha = "f79cfefee633e39596bb0da8134fe04925b3e597";
  const otherSha = "1111111111111111111111111111111111111111";

  // Default pack-only works without a tag for both GitHub and Email.
  const ghPackOnly = validatePluginRelease({ plugin: "github", mode: "pack-only", githubSha: sha });
  assert.equal(ghPackOnly.version, "0.1.0");
  assert.equal(ghPackOnly.bundle_name, "agentinbox-github-mcp-v0.1.0.cjs");
  assert.equal(ghPackOnly.checksum_name, "agentinbox-github-mcp-v0.1.0.cjs.sha256");
  assert.equal(ghPackOnly.tarball_name, "holon-run-agentinbox-plugin-github-0.1.0.tgz");
  assert.equal(ghPackOnly.publish_npm, "false");
  assert.equal(ghPackOnly.publish_github_release, "false");
  assert.equal(ghPackOnly.npm_tag, "latest");
  assert.equal(ghPackOnly.is_prerelease, "false");

  const emailPackOnly = validatePluginRelease({ plugin: "email", mode: "pack-only", githubSha: sha });
  assert.equal(emailPackOnly.package_name, "@holon-run/agentinbox-plugin-email");
  assert.equal(emailPackOnly.bundle_name, "agentinbox-email-mcp-v0.1.0.cjs");
  assert.equal(emailPackOnly.checksum_name, "agentinbox-email-mcp-v0.1.0.cjs.sha256");
  assert.equal(emailPackOnly.publish_npm, "false");
  assert.equal(emailPackOnly.publish_github_release, "false");

  // Publish modes succeed only with exact matching tag and commit SHA.
  const emailRelease = validatePluginRelease({
    plugin: "email",
    mode: "github-release",
    tag: "email-mcp-v0.1.0",
    githubSha: sha,
    tagSha: sha,
  });
  assert.equal(emailRelease.publish_github_release, "true");
  assert.equal(emailRelease.publish_npm, "false");
  assert.equal(emailRelease.tag, "email-mcp-v0.1.0");

  const ghBoth = validatePluginRelease({
    plugin: "github",
    mode: "both",
    tag: "github-mcp-v0.1.0",
    githubSha: sha,
    tagSha: sha,
  });
  assert.equal(ghBoth.publish_github_release, "true");
  assert.equal(ghBoth.publish_npm, "true");

  // Missing tag is rejected in every publish mode.
  for (const mode of ["github-release", "npm", "both"]) {
    assert.throws(
      () => validatePluginRelease({ plugin: "github", mode, tag: "", githubSha: sha }),
      /requires an existing github-mcp-v0\.1\.0 tag/,
    );
  }

  // Cross-plugin tag prefix mismatch and root v* tags are rejected.
  assert.throws(
    () =>
      validatePluginRelease({
        plugin: "email",
        mode: "github-release",
        tag: "github-mcp-v0.1.0",
        githubSha: sha,
        tagSha: sha,
      }),
    /does not match selected plugin "email"/,
  );
  assert.throws(
    () =>
      validatePluginRelease({
        plugin: "github",
        mode: "github-release",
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
        tag: "email-mcp-v0.2.0",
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
        tag: "github-mcp-v0.1.0",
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
        tag: "github-mcp-v0.1.0",
        githubSha: sha,
        tagSha: otherSha,
      }),
    /must point to the exact main commit/,
  );

  // Unsupported plugin / mode rejected.
  assert.throws(() => validatePluginRelease({ plugin: "feishu", mode: "pack-only" }), /Unsupported release plugin/);
  assert.throws(() => validatePluginRelease({ plugin: "github", mode: "auto" }), /Unsupported release mode/);

  // Prerelease versions map to beta dist-tag and prerelease=true.
  const fakeRepo = mkdtempSync(join(realpathSync(tmpdir()), "agentinbox-validate-test-"));
  try {
    mkdirSync(join(fakeRepo, "plugins", "email-mcp"), { recursive: true });
    writeFileSync(
      join(fakeRepo, "plugins", "email-mcp", "package.json"),
      JSON.stringify({ name: "@holon-run/agentinbox-plugin-email", version: "0.2.0-beta.1" }),
      "utf8",
    );
    const prerelease = validatePluginRelease({
      plugin: "email",
      mode: "both",
      tag: "email-mcp-v0.2.0-beta.1",
      githubSha: sha,
      tagSha: sha,
      repoRoot: fakeRepo,
    });
    assert.equal(prerelease.npm_tag, "beta");
    assert.equal(prerelease.is_prerelease, "true");
    assert.equal(prerelease.bundle_name, "agentinbox-email-mcp-v0.2.0-beta.1.cjs");
  } finally {
    rmSync(fakeRepo, { recursive: true, force: true });
  }
});
