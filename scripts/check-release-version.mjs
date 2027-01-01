import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const read = (file) => readFileSync(path.join(root, file), "utf8");
const fail = (message) => {
  console.error("Release version check failed: " + message);
  process.exitCode = 1;
};

const rootPackage = JSON.parse(read("package.json"));
const desktopPackage = JSON.parse(read("apps/desktop-ui/package.json"));
const hostPackage = JSON.parse(read("apps/host-node/package.json"));
const androidGradle = read("apps/android-kotlin/app/build.gradle.kts");
const installer = read("installer/whalechat-electron.iss");
const releaseNotes = read("RELEASE_NOTES.md");

const androidVersionName = androidGradle.match(/versionName\s*=\s*"([^"]+)"/)?.[1];
const androidVersionCode = androidGradle.match(/versionCode\s*=\s*(\d+)/)?.[1];
const installerVersion = installer.match(/^#define MyAppVersion "([^"]+)"$/m)?.[1];
const expectedVersion = desktopPackage.version;

for (const [label, actual] of [
  ["root package", rootPackage.version],
  ["Host package", hostPackage.version],
  ["Android versionName", androidVersionName],
  ["Windows installer", installerVersion],
]) {
  if (actual !== expectedVersion) {
    fail(label + " is " + (actual ?? "missing") + ", expected " + expectedVersion);
  }
}

if (!androidVersionCode || Number(androidVersionCode) < 1) {
  fail("Android versionCode must be a positive integer");
}

if (!releaseNotes.startsWith("# 鲸聊 WhaleChat v" + expectedVersion + " ")) {
  fail("RELEASE_NOTES.md heading must identify v" + expectedVersion);
}

const platformSummary = "桌面 / 主机 / 安装包 **" + expectedVersion + "**；Android **" +
  expectedVersion + "**（versionCode **" + androidVersionCode + "**）";
if (!releaseNotes.includes(platformSummary)) {
  fail("RELEASE_NOTES.md platform/versionCode summary does not match build configuration");
}

const apkInstructions = "whalechat-kotlin-" + expectedVersion + ".apk";
if (!releaseNotes.includes(apkInstructions) ||
    !releaseNotes.includes("versionName " + expectedVersion + " / versionCode " + androidVersionCode)) {
  fail("RELEASE_NOTES.md Android download instructions do not match build configuration");
}

if (process.exitCode) process.exit(process.exitCode);
console.log("Release versions are consistent: " + expectedVersion +
  " (Android versionCode " + androidVersionCode + ").");
