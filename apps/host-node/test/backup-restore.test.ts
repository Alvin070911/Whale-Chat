import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HostService } from "../src/host.js";
import { resolvePaths } from "../src/paths.js";
import { extractBackupArchive, writeBackupArchive } from "../src/backup-format.js";
import { applyPendingRestore, readPendingRestore } from "../src/backup-service.js";

process.env.WHALE_NO_BRIDGE = "1";
process.env.WHALE_WS_PORT = "0";
process.env.WHALE_MEDIA_PORT = "0";
process.env.WHALE_API_PORT = "0";

const PASSWORD = "whale-backup-test-password";
const active: HostService[] = [];
const roots: string[] = [];

afterEach(async () => {
  while (active.length) {
    const host = active.pop()!;
    try { await host.stop(); } catch { /* ignore */ }
    try { await host.dispose(); } catch { /* ignore */ }
  }
  while (roots.length) { try { rmSync(roots.pop()!, { recursive: true, force: true }); } catch { /* ignore */ } }
});

function tempRoot(prefix = "whale-backup-it-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

async function boot(root: string): Promise<HostService> {
  const host = new HostService(resolvePaths(root), { holidayFetch: null });
  host.init();
  await host.start();
  active.push(host);
  return host;
}

async function shutdown(host: HostService): Promise<void> {
  const index = active.indexOf(host);
  if (index >= 0) active.splice(index, 1);
  try { await host.stop(); } catch { /* ignore */ }
  try { await host.dispose(); } catch { /* ignore */ }
}

async function api(host: HostService, method: string, route: string, body?: unknown, token?: string): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== "") headers["x-whale-token"] = token ?? host.apiToken;
  const response = await fetch("http://127.0.0.1:" + host.apiPort + route, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: response.status, body: parsed };
}

interface Seeded { convId: string; photoId: string; photoBytes: Buffer; diaryMediaId: string; }
async function seed(host: HostService): Promise<Seeded> {
  await host.savePrefs({
    deviceName: "源电脑",
    themeMode: "dark",
    accent: "#123456",
    calendarMorningTime: "07:30",
    calendarChatMode: "fixed",
    ai: { persona: "# 全局人格卡\n温柔", behavior: { maxChars: 40 }, maxBubbles: 5 } as never,
    translationDeepseek: { apiKey: "sk-test-backup-secret-1234567890" },
  } as never);
  const conv = await host.createConversation("测试AI会话", "", {
    persona: "# 本对话人格卡\n只属于这个会话",
    language: "ja",
    relationship: "朋友",
    autoTranslate: false,
  });
  await host.sendText("你好，备份测试", { chatId: conv.id });
  await host.addOutgoing({ type: "text", text: "普通会话消息" }, { chatId: "chat", sender: "pc" });
  const photoBytes = Buffer.from("fake-png-image-bytes-" + "p".repeat(128));
  const photo = await host.saveMedia(photoBytes, "photo.png", "image/png");
  await host.addOutgoing(
    { type: "image", mediaId: photo.id, size: photoBytes.length, mimeType: "image/png", width: 8, height: 8 },
    { chatId: "chat", sender: "pc" },
  );
  const diaryBytes = Buffer.from("diary-attachment-" + "d".repeat(64));
  const diaryMedia = await host.saveMedia(diaryBytes, "diary.png", "image/png");
  host.addDiary({ date: "2026-12-31", author: "pc", text: "跨年日记", mood: "开心", media: [{ mediaId: diaryMedia.id, kind: "image", name: "diary.png", size: diaryBytes.length }] });
  host.createCalendarItem({ kind: "event", title: "备份日历事件", note: "日历备注", date: "2026-12-31", startTime: "10:00", endTime: "11:00", remindBefore: 10, repeat: "none", author: "pc" });
  host.store.savePeer({ deviceId: "peer-backup-1", name: "测试手机", publicKeyBase64: "peer-public-key", pairedAt: Date.now() });
  host.store.recordDeletion("deleted-backup-id");
  // 模拟 settings.json 里混入了本该被脱敏的密钥字段。
  const settingsFile = path.join(host.paths.root, "settings.json");
  const settings = JSON.parse(readFileSync(settingsFile, "utf8")) as Record<string, any>;
  settings.translationDeepseekApiKey = "sk-should-never-be-in-backup";
  settings.ai.apiKey = "sk-should-never-be-in-backup";
  settings.ai.nested = { secret: "hide-me", keep: "visible" };
  writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
  return { convId: conv.id, photoId: photo.id, photoBytes, diaryMediaId: diaryMedia.id };
}

function copyBackupInto(hostRoot: string, sourceArchive: string, name = "restore-test.whalebackup"): string {
  mkdirSync(path.join(hostRoot, "tmp"), { recursive: true });
  copyFileSync(sourceArchive, path.join(hostRoot, "tmp", name));
  return name;
}

describe("完整备份创建与恢复（端到端）", () => {
  it("升级场景：加密备份 → 新电脑校验 → 确认 → 重启换入后会话/媒体/日记/日历/设置/人格/身份完整，且保留恢复前数据", async () => {
    const parent = tempRoot("whale-backup-e2e-");
    const sourceRoot = path.join(parent, "source");
    const targetRoot = path.join(parent, "target");
    mkdirSync(targetRoot, { recursive: true });
    const source = await boot(sourceRoot);
    const seeded = await seed(source);
    const sourceCounts = source.store.dataCounts();
    const sourceCert = readFileSync(path.join(sourceRoot, "host-tls.cert.pem"), "utf8");
    const sourceIdentity = readFileSync(path.join(sourceRoot, "identity.key"), "utf8");
    const sourceToken = source.apiToken;

    const created = await api(source, "POST", "/backup/create", { password: PASSWORD, includeDeviceIdentity: true, includeApiKeys: false });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({ ok: true, encrypted: true });
    expect(created.body.includes).toMatchObject({ deviceIdentity: true, apiKeys: false, settings: true, media: true });
    expect(created.body.counts).toMatchObject(sourceCounts);
    const backupFile = path.join(source.paths.tmpDir, created.body.file);
    expect(existsSync(backupFile)).toBe(true);
    const backupBytes = readFileSync(backupFile);
    expect(backupBytes.length).toBe(created.body.bytes);
    // 备份包不应含明文数据库/密钥。
    expect(backupBytes.includes(Buffer.from("sk-test-backup-secret"))).toBe(false);
    expect(backupBytes.includes(Buffer.from("# 全局人格卡"))).toBe(false);
    // 解密检查：条目与设置脱敏。
    const checkDir = path.join(parent, "check");
    const verified = await extractBackupArchive({ filePath: backupFile, password: PASSWORD, targetDir: checkDir });
    const names = verified.header.entries.map((entry) => entry.path);
    expect(names).toContain("whalechat.db");
    expect(names).toContain("settings.json");
    expect(names).toContain("identity.key");
    expect(names).toContain("host-tls.key.pem");
    expect(names).toContain("host-tls.cert.pem");
    expect(names.some((name) => name.startsWith("media/"))).toBe(true);
    expect(names).not.toContain("translation-deepseek.key");
    expect(names).not.toContain("translation-deepseek.key.binding");
    expect(names).not.toContain("api-token");
    const checkedSettings = JSON.parse(readFileSync(path.join(checkDir, "settings.json"), "utf8")) as Record<string, any>;
    expect(checkedSettings.translationDeepseek).toBeUndefined();
    expect(checkedSettings.translationDeepseekApiKey).toBeUndefined();
    expect(checkedSettings.ai.apiKey).toBeUndefined();
    expect(checkedSettings.ai.nested).toEqual({ keep: "visible" });
    expect(readFileSync(path.join(checkDir, "settings.json"), "utf8")).not.toContain("sk-");

    // 新电脑（空数据目录）先启动一次以生成自己的身份；把备份放入其 tmp。
    const targetFile = copyBackupInto(targetRoot, backupFile);
    const target = await boot(targetRoot);
    const targetOldCert = readFileSync(path.join(targetRoot, "host-tls.cert.pem"), "utf8");
    const targetOldToken = target.apiToken;
    expect(targetOldCert).not.toBe(sourceCert);
    // 恢复前：新电脑只有自己的空数据，看不到源数据。
    expect(JSON.stringify((await api(target, "GET", "/history?chatId=chat&limit=50")).body)).not.toContain("普通会话消息");

    const inspected = await api(target, "POST", "/backup/inspect", { file: targetFile });
    expect(inspected.status).toBe(200);
    expect(inspected.body).toMatchObject({ ok: true, encrypted: true, compatible: true, appVersion: "2.1.0" });
    expect(inspected.body.includes.deviceIdentity).toBe(true);

    // 错误密码：不改动当前数据。
    const wrong = await api(target, "POST", "/backup/prepare", { file: targetFile, password: "definitely-wrong-password" });
    expect(wrong.status).toBe(422);
    expect(wrong.body.code).toBe("wrong-password");
    expect(existsSync(path.join(targetRoot, "restore", "pending.json"))).toBe(false);
    expect(readdirSync(path.join(targetRoot, "restore")).filter((name) => name.startsWith("staging-"))).toHaveLength(0);
    expect(JSON.stringify((await api(target, "GET", "/history?chatId=chat&limit=50")).body)).not.toContain("普通会话消息");

    // 正确密码：只写 staging，不触碰在线数据。
    const prepared = await api(target, "POST", "/backup/prepare", { file: targetFile, password: PASSWORD });
    expect(prepared.status).toBe(200);
    expect(prepared.body.stagingId).toMatch(/^[a-f0-9]+$/);
    expect(prepared.body.summary.counts).toMatchObject(sourceCounts);
    expect(prepared.body.summary.includes).toMatchObject({ deviceIdentity: true, apiKeys: false });
    expect(prepared.body.summary.warnings).toEqual([]);
    expect(JSON.stringify((await api(target, "GET", "/history?chatId=chat&limit=50")).body)).not.toContain("普通会话消息");
    const statusStaged = await api(target, "GET", "/backup/status");
    expect(statusStaged.body.pending).toBe(false);
    expect(statusStaged.body.staged.id).toBe(prepared.body.stagingId);

    const confirmed = await api(target, "POST", "/backup/confirm", { stagingId: prepared.body.stagingId });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.restartRequired).toBe(true);
    expect(existsSync(path.join(targetRoot, "restore", "pending.json"))).toBe(true);
    // 重启前在线数据仍为旧数据。
    expect(JSON.stringify((await api(target, "GET", "/history?chatId=chat&limit=50")).body)).not.toContain("普通会话消息");

    // 模拟 host 重启：先停掉旧 host，记录旧数据指纹，再启动新 host（启动阶段换入）。
    await shutdown(target);
    const oldDbHash = sha256File(path.join(targetRoot, "whalechat.db"));
    const oldCert = readFileSync(path.join(targetRoot, "host-tls.cert.pem"), "utf8");
    expect(oldCert).toBe(targetOldCert);
    const restored = await boot(targetRoot);

    // 恢复前备份与状态。
    const status = await api(restored, "GET", "/backup/status");
    expect(status.body.pending).toBe(false);
    expect(status.body.lastRestore).toBeTruthy();
    expect(status.body.lastRestore.previousDir).toMatch(/^previous-[a-z0-9-]+$/);
    const previousDir = path.join(targetRoot, "restore", status.body.lastRestore.previousDir);
    expect(sha256File(path.join(previousDir, "whalechat.db"))).toBe(oldDbHash);
    expect(readFileSync(path.join(previousDir, "host-tls.cert.pem"), "utf8")).toBe(targetOldCert);
    expect(existsSync(path.join(targetRoot, "restore", "pending.json"))).toBe(false);
    expect(readdirSync(path.join(targetRoot, "restore")).filter((name) => name.startsWith("staging-"))).toHaveLength(0);

    // 身份/TLS 随备份迁移，手机配对可继续；api-token 不在备份中，保留本机原有令牌。
    expect(readFileSync(path.join(targetRoot, "host-tls.cert.pem"), "utf8")).toBe(sourceCert);
    expect(readFileSync(path.join(targetRoot, "identity.key"), "utf8")).toBe(sourceIdentity);
    expect(restored.apiToken).toBe(targetOldToken);
    expect(restored.apiToken).not.toBe(sourceToken);
    const health = await api(restored, "GET", "/health");
    expect(health.body.restore).toMatchObject({ previousDir: status.body.lastRestore.previousDir });
    expect(health.body.appVersion).toBe("2.1.0");

    // 会话/消息/人格。
    const conversations = restored.store.conversations();
    expect(conversations.find((item) => item.id === seeded.convId)).toMatchObject({
      title: "测试AI会话",
      persona: "# 本对话人格卡\n只属于这个会话",
      language: "ja",
      relationship: "朋友",
      autoTranslate: false,
    });
    const chatMessages = restored.store.messagesOf("chat", 100);
    expect(chatMessages.map((message) => (message.payload as { text?: string }).text ?? "").join("\n")).toContain("普通会话消息");
    expect(chatMessages.some((message) => message.payload.type === "image" && (message.payload as { mediaId?: string }).mediaId === seeded.photoId)).toBe(true);
    const aiMessages = restored.store.messagesOf(seeded.convId, 100);
    expect(aiMessages.map((message) => (message.payload as { text?: string }).text ?? "").join("\n")).toContain("你好，备份测试");

    // 媒体文件真实可读。
    const restoredPhoto = path.join(restored.paths.mediaDir, seeded.photoId);
    expect(existsSync(restoredPhoto)).toBe(true);
    expect(readFileSync(restoredPhoto).equals(seeded.photoBytes)).toBe(true);
    expect(restored.mediaRecord(seeded.photoId)).not.toBeNull();
    expect(restored.storageStats().orphanCount).toBe(0);

    // 日记（含附件）与日历。
    const diaries = restored.diariesOfDate("2026-12-31");
    expect(diaries).toHaveLength(1);
    expect(diaries[0]).toMatchObject({ date: "2026-12-31", author: "pc", text: "跨年日记", mood: "开心" });
    expect(diaries[0]!.media[0]).toMatchObject({ mediaId: seeded.diaryMediaId, kind: "image" });
    const calendar = restored.calendarList("2026-12-01", "2027-02-01");
    const event = calendar.items.find((item) => item.title === "备份日历事件");
    expect(event).toBeTruthy();
    expect(event).toMatchObject({ kind: "event", date: "2026-12-31", note: "日历备注", startTime: "10:00", endTime: "11:00" });

    // 设置、全局人格与脱敏。
    expect(restored.prefs.deviceName).toBe("源电脑");
    expect(restored.prefs.themeMode).toBe("dark");
    expect(restored.prefs.accent).toBe("#123456");
    expect(restored.prefs.calendarMorningTime).toBe("07:30");
    expect(restored.prefs.calendarChatMode).toBe("fixed");
    expect(restored.personaMarkdown()).toBe("# 全局人格卡\n温柔");
    expect((restored.prefsJson().ai as Record<string, unknown>).behavior).toEqual({ maxChars: 40 });
    expect(restored.prefsJson().translationDeepseek?.hasKey).toBe(false);
    expect(existsSync(path.join(targetRoot, "translation-deepseek.key"))).toBe(false);
    expect(JSON.stringify(restored.prefsJson())).not.toContain("sk-test-backup-secret");
    expect(JSON.stringify(restored.prefsJson())).not.toContain("sk-should-never");

    // 配对设备与删除账本。
    expect(restored.store.findPeer("peer-backup-1")).toMatchObject({ deviceId: "peer-backup-1", name: "测试手机" });
    expect(restored.store.hasDeletion("deleted-backup-id")).toBe(true);
    // 恢复后可继续正常写入。
    await restored.sendText("恢复后的新消息", { chatId: "chat" });
    expect(restored.store.messagesOf("chat", 100).map((message) => (message.payload as { text?: string }).text ?? "").join("\n")).toContain("恢复后的新消息");
  }, 60000);

  it("失败不改数据：错密码/篡改/截断/更新版本均不触碰现有数据", async () => {
    const parent = tempRoot("whale-backup-fail-");
    const sourceRoot = path.join(parent, "source");
    const targetRoot = path.join(parent, "target");
    mkdirSync(targetRoot, { recursive: true });
    const source = await boot(sourceRoot);
    await seed(source);
    const created = await api(source, "POST", "/backup/create", { password: PASSWORD });
    expect(created.status).toBe(200);
    const goodBackup = path.join(source.paths.tmpDir, created.body.file);
    await shutdown(source);

    // 目标机已有自己的数据。
    const target = await boot(targetRoot);
    await target.savePrefs({ deviceName: "原电脑" } as never);
    await target.sendText("原有消息不能丢", { chatId: "chat" });
    const targetSettings = path.join(targetRoot, "settings.json");
    const targetDb = path.join(targetRoot, "whalechat.db");
    const before = {
      history: JSON.stringify((await api(target, "GET", "/history?chatId=chat&limit=100")).body),
      db: sha256File(targetDb),
      settings: sha256File(targetSettings),
      media: readdirSync(target.paths.mediaDir).sort().join(","),
    };
    const assertUnchanged = async (): Promise<void> => {
      expect(JSON.stringify((await api(target, "GET", "/history?chatId=chat&limit=100")).body)).toBe(before.history);
      expect(sha256File(targetDb)).toBe(before.db);
      expect(sha256File(targetSettings)).toBe(before.settings);
      expect(readdirSync(target.paths.mediaDir).sort().join(",")).toBe(before.media);
      expect(existsSync(path.join(targetRoot, "restore", "pending.json"))).toBe(false);
      const restoreDir = path.join(targetRoot, "restore");
      const restoreEntries = existsSync(restoreDir) ? readdirSync(restoreDir) : [];
      expect(restoreEntries.filter((name) => name.startsWith("staging-"))).toHaveLength(0);
      expect(restoreEntries).not.toContain("pending.json");
      expect(restoreEntries.filter((name) => name.startsWith("previous-"))).toHaveLength(0);
      expect(JSON.stringify((await api(target, "GET", "/history?chatId=chat&limit=100")).body)).toContain("原有消息不能丢");
    };

    // 1) 错误密码。
    const wrongFile = copyBackupInto(targetRoot, goodBackup, "restore-wrong.whalebackup");
    const wrong = await api(target, "POST", "/backup/prepare", { file: wrongFile, password: "wrong-password-123" });
    expect(wrong.status).toBe(422);
    await assertUnchanged();

    // 2) 篡改密文。
    const raw = readFileSync(goodBackup);
    const tampered = Buffer.from(raw);
    const headerLen = tampered.readUInt32BE(8);
    tampered[12 + headerLen + 16] = tampered[12 + headerLen + 16]! ^ 0xff;
    const tamperedPath = path.join(parent, "tampered.whalebackup");
    writeFileSync(tamperedPath, tampered);
    const tamperedFile = copyBackupInto(targetRoot, tamperedPath, "restore-tampered.whalebackup");
    const bad = await api(target, "POST", "/backup/prepare", { file: tamperedFile, password: PASSWORD });
    expect(bad.status).toBe(422);
    await assertUnchanged();

    // 3) 截断。
    const truncatedPath = path.join(parent, "truncated.whalebackup");
    writeFileSync(truncatedPath, raw.subarray(0, raw.length - 64));
    const truncatedFile = copyBackupInto(targetRoot, truncatedPath, "restore-truncated.whalebackup");
    const short = await api(target, "POST", "/backup/prepare", { file: truncatedFile, password: PASSWORD });
    expect(short.status).toBe(422);
    await assertUnchanged();

    // 4) 更新版本（即使密码正确、条目结构合法，也在解密前拒绝）。
    const newerPath = path.join(parent, "newer.whalebackup");
    await writeBackupArchive({
      filePath: newerPath,
      entries: [{ path: "whalechat.db", size: 4, data: Buffer.from("fake") }],
      password: PASSWORD,
      appVersion: "99.0.0",
      platform: "win32",
      includes: { database: true, media: false, settings: false, deviceIdentity: false, apiKeys: false, calendarCache: false },
      summary: { counts: { conversations: 0, messages: 0 }, includes: { database: true, media: false, settings: false, deviceIdentity: false, apiKeys: false, calendarCache: false } },
    });
    const newerFile = copyBackupInto(targetRoot, newerPath, "restore-newer.whalebackup");
    const inspectNewer = await api(target, "POST", "/backup/inspect", { file: newerFile });
    expect(inspectNewer.status).toBe(200);
    expect(inspectNewer.body.compatible).toBe(false);
    const newer = await api(target, "POST", "/backup/prepare", { file: newerFile, password: PASSWORD });
    expect(newer.status).toBe(422);
    expect(newer.body.error).toContain("更新版本");
    await assertUnchanged();

    // 5) 无效参数与不存在文件。
    expect((await api(target, "POST", "/backup/prepare", { file: "../evil.whalebackup", password: PASSWORD })).status).toBe(400);
    expect((await api(target, "POST", "/backup/prepare", { file: "restore-missing.whalebackup", password: PASSWORD })).status).toBe(404);
    // 6) 失败后仍能正常校验/暂存/取消；取消后数据不变。
    const goodFile = copyBackupInto(targetRoot, goodBackup, "restore-good.whalebackup");
    const prepared = await api(target, "POST", "/backup/prepare", { file: goodFile, password: PASSWORD });
    expect(prepared.status).toBe(200);
    const canceled = await api(target, "POST", "/backup/cancel", { stagingId: prepared.body.stagingId });
    expect(canceled.status).toBe(200);
    await assertUnchanged();
    // 失败后目标 host 仍可正常服务。
    const health = await api(target, "GET", "/health");
    expect(health.status).toBe(200);
    expect(health.body.ok).toBe(true);
  }, 60000);

  it("不加密备份强制排除一切密钥；可选包含 API 密钥仅加密且显式勾选时生效", async () => {
    const parent = tempRoot("whale-backup-options-");
    const sourceRoot = path.join(parent, "source");
    const source = await boot(sourceRoot);
    await seed(source);
    const keyValue = "sk-test-backup-secret-1234567890";
    expect(readFileSync(path.join(sourceRoot, "translation-deepseek.key"), "utf8")).toBe(keyValue);

    // 未加密 + 勾选密钥/身份 → 拒绝。
    expect((await api(source, "POST", "/backup/create", { includeApiKeys: true })).status).toBe(400);
    expect((await api(source, "POST", "/backup/create", { includeDeviceIdentity: true })).status).toBe(400);
    // 弱密码 → 拒绝。
    expect((await api(source, "POST", "/backup/create", { password: "short" })).status).toBe(400);

    const plain = await api(source, "POST", "/backup/create", {});
    expect(plain.status).toBe(200);
    expect(plain.body).toMatchObject({ ok: true, encrypted: false });
    expect(plain.body.includes).toMatchObject({ deviceIdentity: false, apiKeys: false, database: true, media: true });
    const plainPath = path.join(source.paths.tmpDir, plain.body.file);
    const plainRaw = readFileSync(plainPath);
    expect(plainRaw.includes(Buffer.from("sk-test-backup-secret"))).toBe(false);
    expect(plainRaw.includes(Buffer.from("-----BEGIN PRIVATE KEY-----"))).toBe(false);
    const plainCheck = path.join(parent, "plain-check");
    const plainVerified = await extractBackupArchive({ filePath: plainPath, targetDir: plainCheck });
    const plainNames = plainVerified.header.entries.map((entry) => entry.path);
    expect(plainNames).not.toContain("identity.key");
    expect(plainNames).not.toContain("host-tls.key.pem");
    expect(plainNames).not.toContain("host-tls.cert.pem");
    expect(plainNames).not.toContain("translation-deepseek.key");
    expect(plainNames).not.toContain("translation-deepseek.key.binding");
    expect(plainNames).not.toContain("api-token");
    expect(plainNames.some((name) => name.startsWith("media/"))).toBe(true);
    const plainSettings = JSON.parse(readFileSync(path.join(plainCheck, "settings.json"), "utf8")) as Record<string, any>;
    expect(plainSettings.translationDeepseekApiKey).toBeUndefined();
    expect(plainSettings.ai.apiKey).toBeUndefined();

    // 未加密备份可恢复到空机器（不含身份 → 新机器保持自己的身份；不含 API key）。
    const targetRoot = path.join(parent, "plain-target");
    mkdirSync(targetRoot, { recursive: true });
    const plainTargetFile = copyBackupInto(targetRoot, plainPath, "restore-plain.whalebackup");
    const sourceCert = readFileSync(path.join(sourceRoot, "host-tls.cert.pem"), "utf8");
    const sourceIdentityFile = readFileSync(path.join(sourceRoot, "identity.key"), "utf8");
    const target = await boot(targetRoot);
    const targetCert = readFileSync(path.join(targetRoot, "host-tls.cert.pem"), "utf8");
    expect(targetCert).not.toBe(sourceCert);
    const inspected = await api(target, "POST", "/backup/inspect", { file: plainTargetFile });
    expect(inspected.body).toMatchObject({ encrypted: false, compatible: true });
    const prepared = await api(target, "POST", "/backup/prepare", { file: plainTargetFile });
    expect(prepared.status).toBe(200);
    expect(prepared.body.summary.encrypted).toBe(false);
    const confirmed = await api(target, "POST", "/backup/confirm", { stagingId: prepared.body.stagingId });
    expect(confirmed.status).toBe(200);
    await shutdown(target);
    const restored = await boot(targetRoot);
    expect(readFileSync(path.join(targetRoot, "host-tls.cert.pem"), "utf8")).toBe(targetCert);
    expect(readFileSync(path.join(targetRoot, "identity.key"), "utf8")).not.toBe(sourceIdentityFile);
    expect(existsSync(path.join(targetRoot, "translation-deepseek.key"))).toBe(false);
    expect(restored.prefs.deviceName).toBe("源电脑");
    expect(JSON.stringify((await api(restored, "GET", "/history?chatId=chat&limit=100")).body)).toContain("普通会话消息");
    expect(restored.store.messagesOf("chat", 100).some((message) => message.payload.type === "image")).toBe(true);
    expect(restored.diariesOfDate("2026-12-31")).toHaveLength(1);

    // 加密 + 显式勾选 API 密钥：才包含 DeepSeek key 与绑定记录。
    const withKey = await api(source, "POST", "/backup/create", { password: PASSWORD, includeDeviceIdentity: false, includeApiKeys: true });
    expect(withKey.status).toBe(200);
    expect(withKey.body.includes).toMatchObject({ apiKeys: true, deviceIdentity: false });
    const keyCheckDir = path.join(parent, "key-check");
    const keyVerified = await extractBackupArchive({ filePath: path.join(source.paths.tmpDir, withKey.body.file), password: PASSWORD, targetDir: keyCheckDir });
    const keyNames = keyVerified.header.entries.map((entry) => entry.path);
    expect(keyNames).toContain("translation-deepseek.key");
    expect(keyNames).toContain("translation-deepseek.key.binding");
    expect(keyNames).not.toContain("identity.key");
    expect(readFileSync(path.join(keyCheckDir, "translation-deepseek.key"), "utf8")).toBe(keyValue);
    expect(readFileSync(path.join(keyCheckDir, "translation-deepseek.key.binding"), "utf8")).toContain("https://api.deepseek.com");
  }, 60000);

  it("API 鉴权：所有 /backup 接口必须带本机令牌；参数/并发冲突返回明确状态", async () => {
    const root = tempRoot("whale-backup-auth-");
    const host = await boot(root);
    const routes: Array<[string, unknown]> = [
      ["/backup/status", undefined],
      ["/backup/create", {}],
      ["/backup/inspect", { file: "restore-x.whalebackup" }],
      ["/backup/prepare", { file: "restore-x.whalebackup", password: PASSWORD }],
      ["/backup/confirm", { stagingId: "abc" }],
      ["/backup/cancel", {}],
      ["/backup/discard", { file: "restore-x.whalebackup" }],
    ];
    for (const [route, body] of routes) {
      const method = route === "/backup/status" ? "GET" : "POST";
      const noToken = await api(host, method, route, body, "");
      expect(noToken.status, route + " 无令牌").toBe(401);
      const badToken = await api(host, method, route, body, "0".repeat(48));
      expect(badToken.status, route + " 错令牌").toBe(401);
    }
    // 已鉴权但参数非法：明确 400/404/409，而不是 401/500。
    expect((await api(host, "POST", "/backup/inspect", { file: "nope.txt" })).status).toBe(400);
    expect((await api(host, "POST", "/backup/inspect", { file: "restore-missing.whalebackup" })).status).toBe(404);
    expect((await api(host, "POST", "/backup/confirm", { stagingId: "deadbeef" })).status).toBe(409);
    expect((await api(host, "POST", "/backup/cancel", {})).status).toBe(200);
    const status = await api(host, "GET", "/backup/status");
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ ok: true, busy: null, pending: false, staged: null });
    expect(status.body.appVersion).toBe("2.1.0");
    // 备份创建后，discard 只能删除 tmp 下的备份文件，不能删任意路径。
    const created = await api(host, "POST", "/backup/create", { password: PASSWORD, includeDeviceIdentity: false });
    expect(created.status).toBe(200);
    const filePath = path.join(host.paths.tmpDir, created.body.file);
    expect(existsSync(filePath)).toBe(true);
    expect((await api(host, "POST", "/backup/discard", { file: created.body.file })).status).toBe(200);
    expect(existsSync(filePath)).toBe(false);
    expect((await api(host, "POST", "/backup/discard", { file: "../settings.json" })).status).toBe(400);
  }, 60000);

  it("启动换入：暂存不完整时放弃恢复，现有数据与 pending 外的文件保持不变", () => {
    const root = tempRoot("whale-backup-apply-");
    const paths = resolvePaths(root);
    writeFileSync(path.join(root, "whalechat.db"), "old-db-content");
    writeFileSync(path.join(paths.mediaDir, "old-media"), "old-media-content");
    writeFileSync(path.join(root, "settings.json"), JSON.stringify({ deviceName: "旧电脑" }));
    const restoreDir = path.join(root, "restore");
    mkdirSync(path.join(restoreDir, "staging-deadbeef"), { recursive: true });
    writeFileSync(path.join(restoreDir, "pending.json"), JSON.stringify({
      id: "deadbeef", stagingDir: "staging-deadbeef", createdAt: Date.now(), backup: { appVersion: "2.1.0" },
    }));
    expect(readPendingRestore(paths)).not.toBeNull();
    const outcome = applyPendingRestore(paths);
    expect(outcome).toBeNull();
    expect(readFileSync(path.join(root, "whalechat.db"), "utf8")).toBe("old-db-content");
    expect(readFileSync(path.join(paths.mediaDir, "old-media"), "utf8")).toBe("old-media-content");
    expect(JSON.parse(readFileSync(path.join(root, "settings.json"), "utf8")).deviceName).toBe("旧电脑");
    expect(readPendingRestore(paths)).toBeNull();
    expect(existsSync(path.join(restoreDir, "staging-deadbeef"))).toBe(false);
    expect(existsSync(path.join(restoreDir, "last-error.json"))).toBe(true);
    expect(existsSync(path.join(restoreDir, "last.json"))).toBe(false);
    // 没有 pending 时再次调用是安全的空操作。
    expect(applyPendingRestore(paths)).toBeNull();
    expect(readFileSync(path.join(root, "whalechat.db"), "utf8")).toBe("old-db-content");
  });
});
