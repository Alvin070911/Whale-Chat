import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { tmpdir } from "node:os";

const sourceRoot = path.resolve(import.meta.dirname, "..");
const fixtureFiles = [
  "package.json",
  "package-lock.json",
  "RELEASE_NOTES.md",
  "CHANGELOG.md",
  "apps/desktop-ui/package.json",
  "apps/host-node/package.json",
  "apps/android-kotlin/app/build.gradle.kts",
  "apps/android-kotlin/app/src/main/java/com/whalechat/whalechat/net/WhaleClient.kt",
  "apps/android-kotlin/app/src/main/java/com/whalechat/whalechat/protocol/Wire.kt",
  "installer/whalechat-electron.iss",
  "scripts/check-release-version.mjs",
];

function makeFixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "whale-release-version-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const relative of fixtureFiles) {
    const destination = path.join(root, relative);
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(path.join(sourceRoot, relative), destination);
  }
  return root;
}

function runGuard(root) {
  return spawnSync(process.execPath, [path.join(root, "scripts/check-release-version.mjs")], {
    cwd: root,
    encoding: "utf8",
  });
}

function replaceOnce(file, from, to) {
  const fullPath = path.join(file.root, file.relative);
  const source = readFileSync(fullPath, "utf8");
  assert.equal(source.split(from).length - 1, 1, "fixture mutation anchor must be unique");
  writeFileSync(fullPath, source.replace(from, to), "utf8");
}

test("release version guard accepts the aligned release metadata", (t) => {
  const root = makeFixture(t);
  const result = runGuard(root);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Release versions are consistent: 2\.1\.0/);
});

test("release version guard rejects an Android versionName mismatch", (t) => {
  const root = makeFixture(t);
  replaceOnce({ root, relative: "apps/android-kotlin/app/build.gradle.kts" }, 'versionName = "2.1.0"', 'versionName = "1.4.0"');
  const result = runGuard(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Android versionName is 1\.4\.0, expected 2\.1\.0/);
});

test("release version guard rejects a stale Android runtime appVersion", (t) => {
  const root = makeFixture(t);
  replaceOnce({ root, relative: "apps/android-kotlin/app/src/main/java/com/whalechat/whalechat/net/WhaleClient.kt" }, 'appVersion = "2.1.0"', 'appVersion = "1.4.0"');
  const result = runGuard(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Android runtime appVersion is 1\.4\.0/);
});

test("release version guard rejects reuse of the already released Android versionCode", (t) => {
  const root = makeFixture(t);
  replaceOnce({ root, relative: "apps/android-kotlin/app/build.gradle.kts" }, "versionCode = 14", "versionCode = 9");
  const result = runGuard(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /versionCode must be at least 10/);
});

test("release workflow keeps the tag bound to the package version", () => {
  const workflow = readFileSync(path.join(sourceRoot, ".github/workflows/release.yml"), "utf8");
  assert.match(workflow, /test "\$RELEASE_TAG" = "v\$version"/);
});
