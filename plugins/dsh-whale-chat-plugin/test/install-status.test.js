import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const installScript = join(here, "..", "install.mjs");
const tempDirs = [];

function makeProfile() {
  const profile = mkdtempSync(join(tmpdir(), "whale-plugin-status-"));
  tempDirs.push(profile);
  writeFileSync(join(profile, "package.json"), JSON.stringify({
    name: "whale-plugin-status-test",
    dependencies: {},
    dsh: { profile: { bundles: ["dsh-whale-chat"] } },
  }, null, 2));
  return profile;
}

function runInstall(profile, args = []) {
  return execFileSync(process.execPath, [installScript, ...args], {
    env: { ...process.env, DSH_PROFILE_DIR: profile },
    encoding: "utf8",
  });
}

function readStatus(profile) {
  return JSON.parse(runInstall(profile, ["--status"]));
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("install.mjs：已安装插件文件更新检测", () => {
  it("未安装时不报告需要更新", () => {
    const profile = makeProfile();
    const status = readStatus(profile);
    expect(status.installed).toBe(false);
    expect(status.updateAvailable).toBe(false);
  });

  it("已安装副本与当前插件文件不同时报告 updateAvailable，安装后恢复一致", () => {
    const profile = makeProfile();
    const target = join(profile, "node_modules", "dsh-whale-chat");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "package.json"), JSON.stringify({ name: "dsh-whale-chat", version: "0.4.0" }));
    writeFileSync(join(target, "index.js"), "// old installed plugin code\n");

    const before = readStatus(profile);
    expect(before.installed).toBe(true);
    expect(before.updateAvailable).toBe(true);
    expect(before.bundledVersion).toBe("0.4.0");

    runInstall(profile);
    const after = readStatus(profile);
    expect(after.installed).toBe(true);
    expect(after.updateAvailable).toBe(false);
    expect(after.installedVersion).toBe(after.bundledVersion);
  });
});
