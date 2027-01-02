#!/usr/bin/env node
/**
 * 把鲸聊插件装进 DSH 的 desktop profile。
 *
 *   node install.mjs            安装 / 更新
 *   node install.mjs --remove   卸载
 *   node install.mjs --status   看装没装
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const profile = process.env.DSH_PROFILE_DIR ?? join(homedir(), '.dsh', 'profiles', 'desktop');
const target = join(profile, 'node_modules', 'dsh-whale-chat');
const manifest = join(profile, 'package.json');
const PACKAGE_NAME = 'dsh-whale-chat';

function readManifest() {
  if (!existsSync(manifest)) throw new Error('找不到 DSH profile：' + manifest);
  // DSH 自己的文件可能带 BOM，先剥掉
  return JSON.parse(readFileSync(manifest, 'utf8').replace(/^\uFEFF/, ''));
}

function writeManifest(json) {
  // 改 profile 之前先备份，出事能原样放回去
  try {
    writeFileSync(manifest + '.whale-bak', readFileSync(manifest, 'utf8'));
  } catch {
    // 备份失败也继续
  }
  writeFileSync(manifest, JSON.stringify(json, null, 2) + '\n');
}

/** DSH 要求插件包里有 dsh.bundle.patch，少了会直接进恢复模式。 */
function assertPackaged() {
  const local = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'));
  const patch = local?.dsh?.bundle?.patch;
  if (!patch) throw new Error('插件 package.json 缺少 dsh.bundle.patch，装了会让 DSH 进恢复模式');
  if (!existsSync(join(here, patch))) throw new Error('找不到 patch 文件：' + patch);
}

const PLUGIN_FILES = ['package.json', 'index.js', 'cordis.patch.yml', 'README.md'];

/** 列出安装脚本会复制的插件文件（用于判断已安装副本是否落后于当前安装包）。 */
function collectPluginFiles(root) {
  const out = [];
  for (const name of PLUGIN_FILES) {
    if (existsSync(join(root, name))) out.push(name);
  }
  const asr = join(root, 'asr');
  if (existsSync(asr)) {
    const walk = (dir, rel) => {
      const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const relPath = rel ? rel + '/' + entry.name : entry.name;
        if (entry.isDirectory()) walk(join(dir, entry.name), relPath);
        else if (entry.isFile()) out.push('asr/' + relPath);
      }
    };
    walk(asr, '');
  }
  return out.sort();
}

function pluginFingerprint(root) {
  const hash = createHash('sha256');
  for (const rel of collectPluginFiles(root)) {
    hash.update(rel);
    hash.update('\0');
    hash.update(readFileSync(join(root, rel)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function compareVersions(left, right) {
  const parse = (value) => String(value ?? '').replace(/^v/i, '').split(/[.+-]/).map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}
function readVersion(root) {
  try {
    return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
}
function isEnabled(json) {
  return (json?.dsh?.profile?.bundles ?? []).includes(PACKAGE_NAME);
}

function setEnabled(json, enabled) {
  json.dsh = json.dsh ?? {};
  json.dsh.profile = json.dsh.profile ?? {};
  const bundles = new Set(json.dsh.profile.bundles ?? []);
  if (enabled) bundles.add(PACKAGE_NAME);
  else bundles.delete(PACKAGE_NAME);
  json.dsh.profile.bundles = [...bundles];
  return json;
}

const action = process.argv.includes('--remove')
  ? 'remove'
  : process.argv.includes('--status')
    ? 'status'
    : 'install';

const json = readManifest();

if (action === 'status') {
  const installed = existsSync(target);
  const bundledVersion = readVersion(here);
  const installedVersion = installed ? readVersion(target) : null;
  let contentDiffers = false;
  if (installed) {
    try {
      contentDiffers = pluginFingerprint(here) !== pluginFingerprint(target);
    } catch {
      contentDiffers = true;
    }
  }
  // 版本号优先；同版本但文件内容不同（热修复/旧副本）也视为需要更新。
  const versionOutdated = Boolean(installedVersion && bundledVersion && compareVersions(installedVersion, bundledVersion) < 0);
  const updateAvailable = installed && (versionOutdated || contentDiffers);
  console.log(JSON.stringify({
    profile,
    installed,
    enabled: isEnabled(json),
    path: target,
    bundledVersion,
    installedVersion,
    versionOutdated,
    contentDiffers,
    updateAvailable,
  }, null, 2));
  process.exit(0);
}

if (action === 'remove') {
  rmSync(target, { recursive: true, force: true });
  setEnabled(json, false);
  writeManifest(json);
  console.log('已卸载。重启 DSH Desktop 生效。');
  process.exit(0);
}

// install
assertPackaged();
rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
for (const file of ['package.json', 'index.js', 'cordis.patch.yml', 'README.md']) {
  const source = join(here, file);
  if (existsSync(source)) cpSync(source, join(target, file));
}
// 语音转写的 python 脚本要跟着走，不然装完听不懂语音
const asrDir = join(here, 'asr');
if (existsSync(asrDir)) cpSync(asrDir, join(target, 'asr'), { recursive: true });
setEnabled(json, true);
writeManifest(json);
console.log('已安装到 ' + target);
console.log('已加入 profile bundles。重启 DSH Desktop 后生效。');
console.log('日志：' + join(homedir(), '.dsh', 'whale-chat-plugin.log'));
