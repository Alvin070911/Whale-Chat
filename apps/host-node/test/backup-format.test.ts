import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BACKUP_FORMAT_VERSION, BackupFormatError, assertBackupCompatible, compareAppVersions,
  extractBackupArchive, isValidBackupEntryPath, readBackupInfo, writeBackupArchive,
} from "../src/backup-format.js";
import { sanitizeSettingsForBackup } from "../src/backup-service.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) { try { rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ } }
});
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "whale-backup-format-"));
  dirs.push(dir);
  return dir;
}

const includes = { database: true, media: true, settings: true, deviceIdentity: true, apiKeys: false, calendarCache: false };
const summary = { counts: { conversations: 1, messages: 2, media: 1 }, includes };
const dbBytes = Buffer.from("sqlite-snapshot-bytes-" + "x".repeat(4000));
const settingsBytes = Buffer.from(JSON.stringify({ deviceName: "测试机", themeMode: "dark" }));
const mediaBytes = Buffer.from("media-payload-" + "y".repeat(2500));

async function build(archive: string, options: { password?: string; chunkSize?: number; appVersion?: string; entries?: Array<{ path: string; data: Buffer }> } = {}) {
  const entries = options.entries ?? [
    { path: "whalechat.db", data: dbBytes },
    { path: "media/" + "a".repeat(64), data: mediaBytes },
    { path: "settings.json", data: settingsBytes },
  ];
  return writeBackupArchive({
    filePath: archive,
    entries: entries.map((entry) => ({ path: entry.path, size: entry.data.length, data: entry.data })),
    ...(options.password ? { password: options.password } : {}),
    appVersion: options.appVersion ?? "2.0.0",
    platform: "win32",
    includes,
    summary,
    warnings: ["示例告警"],
    chunkSize: options.chunkSize ?? 1024,
  });
}

describe("backup archive format", () => {
  it("加密备份可往返，且分块/哈希/尾部完整", async () => {
    const dir = tempDir();
    const archive = path.join(dir, "backup.whalebackup");
    const written = await build(archive, { password: "correct horse battery", chunkSize: 1024 });
    const info = readBackupInfo(archive);
    expect(info.encrypted).toBe(true);
    expect(info.formatVersion).toBe(BACKUP_FORMAT_VERSION);
    expect(info.entries.map((item) => item.path)).toEqual(["whalechat.db", "media/" + "a".repeat(64), "settings.json"]);
    expect(info.entries[0]!.size).toBe(dbBytes.length);
    expect(existsSync(archive)).toBe(true);
    // 密文不应包含明文数据库内容。
    expect(readFileSync(archive).includes(Buffer.from("sqlite-snapshot-bytes-"))).toBe(false);
    const target = path.join(dir, "staging");
    const verified = await extractBackupArchive({ filePath: archive, password: "correct horse battery", targetDir: target });
    expect(readFileSync(path.join(target, "whalechat.db")).equals(dbBytes)).toBe(true);
    expect(readFileSync(path.join(target, "media", "a".repeat(64))).equals(mediaBytes)).toBe(true);
    expect(readFileSync(path.join(target, "settings.json")).equals(settingsBytes)).toBe(true);
    expect(verified.header.encrypted).toBe(true);
    expect(verified.trailer.warnings).toEqual(["示例告警"]);
    expect(verified.entries).toHaveLength(3);
    expect(verified.entries[0]!.sha256).toBe(written.trailer.entries[0]!.sha256);
    expect(verified.trailer.summary.counts).toMatchObject({ conversations: 1, messages: 2 });
  });

  it("未加密备份可往返，且条目哈希记录在尾部", async () => {
    const dir = tempDir();
    const archive = path.join(dir, "plain.whalebackup");
    const written = await build(archive, {});
    expect(written.header.encrypted).toBe(false);
    expect(written.header.kdf).toBeUndefined();
    expect(written.header.cipher).toBeUndefined();
    const target = path.join(dir, "staging");
    const verified = await extractBackupArchive({ filePath: archive, targetDir: target });
    expect(readFileSync(path.join(target, "whalechat.db")).equals(dbBytes)).toBe(true);
    expect(verified.entries[0]!.sha256).toBe(written.trailer.entries[0]!.sha256);
  });

  it("错误密码在写入任何恢复文件之前失败，且不产生数据文件", async () => {
    const dir = tempDir();
    const archive = path.join(dir, "backup.whalebackup");
    await build(archive, { password: "correct horse battery" });
    const target = path.join(dir, "staging");
    await expect(extractBackupArchive({ filePath: archive, password: "wrong password!!", targetDir: target })).rejects.toMatchObject({ name: "BackupFormatError", code: "password" });
    expect(existsSync(path.join(target, "whalechat.db"))).toBe(false);
    await expect(extractBackupArchive({ filePath: archive, targetDir: target })).rejects.toMatchObject({ code: "password" });
    expect(existsSync(path.join(target, "whalechat.db"))).toBe(false);
  });

  it("密文/尾部被篡改、截断、追加数据都会被拒绝", async () => {
    const dir = tempDir();
    const archive = path.join(dir, "backup.whalebackup");
    await build(archive, { password: "correct horse battery" });
    const raw = readFileSync(archive);
    const headerLen = raw.readUInt32BE(8);
    const dataStart = 12 + headerLen;

    // 篡改第一个条目的密文。
    const tampered = path.join(dir, "tampered.whalebackup");
    const copy = Buffer.from(raw);
    copy[dataStart + 10] = copy[dataStart + 10]! ^ 0xff;
    writeFileSync(tampered, copy);
    await expect(extractBackupArchive({ filePath: tampered, password: "correct horse battery", targetDir: path.join(dir, "t1") })).rejects.toMatchObject({ code: "corrupt" });

    // 篡改尾部认证数据。
    const badTrailer = path.join(dir, "bad-trailer.whalebackup");
    const copy2 = Buffer.from(raw);
    copy2[copy2.length - 1] = copy2[copy2.length - 1]! ^ 0xff;
    writeFileSync(badTrailer, copy2);
    await expect(extractBackupArchive({ filePath: badTrailer, password: "correct horse battery", targetDir: path.join(dir, "t2") })).rejects.toMatchObject({ code: "corrupt" });

    // 截断。
    const truncated = path.join(dir, "truncated.whalebackup");
    copyFileSync(archive, truncated);
    truncateSync(truncated, raw.length - 40);
    await expect(extractBackupArchive({ filePath: truncated, password: "correct horse battery", targetDir: path.join(dir, "t3") })).rejects.toMatchObject({ code: "corrupt" });

    // 追加垃圾。
    const appended = path.join(dir, "appended.whalebackup");
    writeFileSync(appended, Buffer.concat([raw, Buffer.from("garbage")]));
    await expect(extractBackupArchive({ filePath: appended, password: "correct horse battery", targetDir: path.join(dir, "t4") })).rejects.toMatchObject({ code: "corrupt" });
  });

  it("未加密备份中媒体被改一个字节也会被条目摘要拒绝", async () => {
    const dir = tempDir();
    const archive = path.join(dir, "plain.whalebackup");
    const written = await build(archive, {});
    const raw = readFileSync(archive);
    const headerLen = raw.readUInt32BE(8);
    const dbEnd = 12 + headerLen + dbBytes.length;
    const copy = Buffer.from(raw);
    copy[dbEnd + 20] = copy[dbEnd + 20]! ^ 0x01;
    const tampered = path.join(dir, "tampered.whalebackup");
    writeFileSync(tampered, copy);
    await expect(extractBackupArchive({ filePath: tampered, targetDir: path.join(dir, "t") })).rejects.toMatchObject({ code: "corrupt" });
    expect(written.header.entries[1]!.size).toBe(mediaBytes.length);
  });

  it("拒绝不在白名单的条目路径与伪造的版本", async () => {
    const dir = tempDir();
    const archive = path.join(dir, "evil.whalebackup");
    await expect(writeBackupArchive({
      filePath: archive, entries: [{ path: "../escape.txt", size: 1, data: Buffer.from("x") }],
      appVersion: "2.0.0", platform: "win32", includes, summary,
    })).rejects.toBeInstanceOf(BackupFormatError);
    expect(isValidBackupEntryPath("../escape.txt")).toBe(false);
    expect(isValidBackupEntryPath("media/../../x")).toBe(false);
    expect(isValidBackupEntryPath("media/" + "A".repeat(64))).toBe(false);
    expect(isValidBackupEntryPath("whalechat.db")).toBe(true);
    expect(isValidBackupEntryPath("media/" + "b".repeat(64))).toBe(true);
    expect(compareAppVersions("2.0.0", "2.0.0")).toBe(0);
    expect(compareAppVersions("2.1.0", "2.0.0")).toBe(1);
    expect(compareAppVersions("2.0.0", "2.1.0")).toBe(-1);
    const newer = path.join(dir, "newer.whalebackup");
    await build(newer, { appVersion: "99.0.0" });
    const header = readBackupInfo(newer);
    expect(() => assertBackupCompatible(header, "2.0.0")).toThrowError(/更新版本/);
    expect(() => assertBackupCompatible(header, "99.0.0")).not.toThrow();
  });

  it("设置脱敏会递归移除 API 密钥类字段而保留普通设置", () => {
    const sanitized = sanitizeSettingsForBackup(JSON.stringify({
      deviceName: "电脑",
      themeMode: "dark",
      translationDeepseek: { hasKey: true, keyHint: "••••1234", apiKey: "sk-secret" },
      translationDeepseekApiKey: "sk-secret",
      translationDeepseekBaseUrl: "https://api.deepseek.com",
      ai: { persona: "人格卡", apiKey: "sk-secret", nested: { token: "keep", secret: "drop" } },
    }));
    expect(sanitized).not.toBeNull();
    const value = JSON.parse(sanitized!) as Record<string, any>;
    expect(value.deviceName).toBe("电脑");
    expect(value.themeMode).toBe("dark");
    expect(value.translationDeepseek).toBeUndefined();
    expect(value.translationDeepseekApiKey).toBeUndefined();
    expect(value.translationDeepseekBaseUrl).toBe("https://api.deepseek.com");
    expect(value.ai.persona).toBe("人格卡");
    expect(value.ai.apiKey).toBeUndefined();
    expect(value.ai.nested.token).toBe("keep");
    expect(value.ai.nested.secret).toBeUndefined();
    expect(sanitizeSettingsForBackup("not-json")).toBeNull();
  });
});
