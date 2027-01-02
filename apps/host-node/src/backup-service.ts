import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  BackupFormatError, BACKUP_CHUNK_SIZE, BACKUP_FORMAT_VERSION,
  assertBackupCompatible, compareAppVersions, extractBackupArchive, readBackupInfo, writeBackupArchive,
  type BackupCounts, type BackupHeader, type BackupIncludes, type BackupTrailer, type BackupTrailerEntry,
} from "./backup-format.js";
import { log, type HostPaths } from "./paths.js";
import type { MessageStore } from "./store.js";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as typeof import("node:sqlite");

export const RESTORE_DIRNAME = "restore";
export const PENDING_FILENAME = "pending.json";
export const LAST_RESTORE_FILENAME = "last.json";
export const LAST_ERROR_FILENAME = "last-error.json";
const PREVIOUS_KEEP = 3;
const TMP_BACKUP_PATTERN = /^(?:backup|restore)-[a-z0-9-]+\.whalebackup$/;
const STAGING_PATTERN = /^staging-[a-z0-9]+$/;
const OPTIONAL_TOP_LEVEL = [
  "settings.json",
  "theme.json",
  "identity.key",
  "host-tls.key.pem",
  "host-tls.cert.pem",
  "translation-deepseek.key",
  "translation-deepseek.key.binding",
  "calendar-holidays-cache.json",
] as const;
const SECRET_SETTING_KEYS = new Set([
  "translationdeepseek",
  "translationdeepseekapikey",
  "apikey",
  "api_key",
  "apikey",
  "deepseekapikey",
  "secret",
  "password",
  "privatekey",
  "authorization",
  "accesstoken",
  "refreshtoken",
  "x-whale-token",
]);

/** 备份/恢复业务错误：由 API 层映射为 HTTP 状态；message 可直接给用户看。 */
export class BackupError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
    this.name = "BackupError";
  }
}

export interface BackupLastRestore {
  appliedAt: number;
  previousDir: string;
  backupCreatedAt?: number;
  backupAppVersion?: string;
}

export interface BackupLastError {
  at: number;
  message: string;
}

export interface BackupCreateInput {
  password?: string;
  includeDeviceIdentity?: boolean;
  includeApiKeys?: boolean;
}

export interface BackupCreateOutput {
  ok: true;
  file: string;
  suggestedName: string;
  bytes: number;
  sha256: string;
  encrypted: boolean;
  createdAt: number;
  appVersion: string;
  includes: BackupIncludes;
  counts: Partial<BackupCounts>;
  warnings: string[];
}

export interface BackupInspectOutput {
  ok: true;
  formatVersion: number;
  appVersion: string;
  createdAt: number;
  platform: string;
  encrypted: boolean;
  entries: number;
  totalBytes: number;
  includes: BackupIncludes;
  compatible: boolean;
  reason?: string;
}

export interface RestoreSummary {
  backupFileName: string;
  createdAt: number;
  appVersion: string;
  platform: string;
  encrypted: boolean;
  includes: BackupIncludes;
  entries: number;
  totalBytes: number;
  counts: Partial<BackupCounts>;
  warnings: string[];
}

export interface BackupPrepareOutput {
  ok: true;
  stagingId: string;
  summary: RestoreSummary;
}

export interface BackupStatusOutput {
  ok: true;
  busy: "create" | "prepare" | null;
  pending: boolean;
  staged: { id: string; summary: RestoreSummary } | null;
  lastRestore: BackupLastRestore | null;
  lastError: BackupLastError | null;
  previous: string[];
  appVersion: string;
}

export interface PendingRestore {
  id: string;
  stagingDir: string;
  createdAt: number;
  backup: { createdAt?: number; appVersion?: string; platform?: string };
}

/** 当前应用版本：Electron 启动 host 时通过 WHALECHAT_VERSION 注入；开发/测试环境回退。 */
export function currentAppVersion(): string {
  const raw = (process.env.WHALECHAT_VERSION ?? "").trim();
  if (/^\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z.-]+)?$/.test(raw)) return raw;
  return "2.0.0";
}

/** 递归剔除设置里已知的密钥字段；DeepSeek 密钥本身单独存放在文件，不写入 settings.json。 */
export function sanitizeSettingsForBackup(raw: string): string | null {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  const scrub = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(scrub);
    if (!value || typeof value !== "object") return value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_SETTING_KEYS.has(key.toLowerCase())) continue;
      out[key] = scrub(item);
    }
    return out;
  };
  return JSON.stringify(scrub(parsed), null, 2);
}

function formatStamp(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    date.getFullYear().toString() + pad(date.getMonth() + 1) + pad(date.getDate()) + "-" +
    pad(date.getHours()) + pad(date.getMinutes()) + pad(date.getSeconds()) + "-" + String(date.getMilliseconds()).padStart(3, "0")
  );
}

function formatSuggestedName(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return "鲸聊备份-" + date.getFullYear() + pad(date.getMonth() + 1) + pad(date.getDate()) + "-" + pad(date.getHours()) + pad(date.getMinutes()) + ".whalebackup";
}

function restoreDir(paths: HostPaths): string {
  return path.join(paths.root, RESTORE_DIRNAME);
}

function readJsonFile<T>(file: string): T | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + ".tmp-" + randomBytes(6).toString("hex");
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, file);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* best effort */ }
    throw error;
  }
}

function isDirectory(target: string): boolean {
  try { return statSync(target).isDirectory(); } catch { return false; }
}

function isRegularFile(target: string): boolean {
  try { const info = lstatSync(target); return info.isFile() && !info.isSymbolicLink(); } catch { return false; }
}

function resolveTmpBackup(paths: HostPaths, file: unknown): string {
  if (typeof file !== "string" || !TMP_BACKUP_PATTERN.test(file)) {
    throw new BackupError("备份文件参数无效", 400, "bad-file");
  }
  const full = path.join(paths.tmpDir, file);
  let info;
  try { info = lstatSync(full); } catch { throw new BackupError("找不到备份文件，请重新选择", 404, "not-found"); }
  if (!info.isFile() || info.isSymbolicLink()) throw new BackupError("备份文件无效", 400, "bad-file");
  return full;
}

function mapFormatError(error: unknown): BackupError {
  if (error instanceof BackupError) return error;
  if (error instanceof BackupFormatError) {
    if (error.code === "password") return new BackupError(error.message, 422, "wrong-password");
    if (error.code === "version") return new BackupError(error.message, 422, "unsupported-version");
    if (error.code === "limit") return new BackupError(error.message, 422, "limit");
    return new BackupError(error.message, 422, "corrupt");
  }
  return new BackupError("备份/恢复失败：" + (error instanceof Error ? error.message : String(error)), 500, "internal");
}

/** 读取待应用的恢复标记（只读；启动时与 status 用）。 */
export function readPendingRestore(paths: HostPaths): PendingRestore | null {
  const parsed = readJsonFile<Record<string, unknown>>(path.join(restoreDir(paths), PENDING_FILENAME));
  if (!parsed) return null;
  if (typeof parsed.id !== "string" || !/^[a-z0-9]+$/.test(parsed.id)) return null;
  if (typeof parsed.stagingDir !== "string" || !STAGING_PATTERN.test(parsed.stagingDir)) return null;
  if (typeof parsed.createdAt !== "number" || !Number.isFinite(parsed.createdAt)) return null;
  return {
    id: parsed.id,
    stagingDir: parsed.stagingDir,
    createdAt: parsed.createdAt,
    backup: parsed.backup && typeof parsed.backup === "object" ? (parsed.backup as PendingRestore["backup"]) : {},
  };
}

/** 清理没有对应 pending 的恢复暂存目录（prepare 后未确认就被取消/崩溃的残留）。 */
export function cleanupOrphanStaging(paths: HostPaths): void {
  const dir = restoreDir(paths);
  if (!isDirectory(dir)) return;
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!STAGING_PATTERN.test(name)) continue;
    try { rmSync(path.join(dir, name), { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

function validateStagedDatabase(file: string): { counts: Partial<BackupCounts>; mediaIds: string[] } {
  if (!isRegularFile(file)) throw new BackupError("备份中缺少数据库文件（whalechat.db）", 422, "db-missing");
  let db;
  try { db = new DatabaseSync(file); } catch { throw new BackupError("备份中的数据库无法打开", 422, "db-invalid"); }
  try {
    const rows = db.prepare("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
    const first = rows[0];
    const integrity = first ? String(Object.values(first)[0] ?? "") : "";
    if (integrity !== "ok") throw new BackupError("备份中的数据库完整性校验失败", 422, "db-invalid");
    const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name?: unknown }>;
    const tables = new Set(tableRows.map((row) => String(row.name ?? "")));
    for (const required of ["messages", "conversations"]) {
      if (!tables.has(required)) throw new BackupError("备份中的数据库缺少必要的数据表", 422, "db-invalid");
    }
    const count = (table: string): number => {
      if (!tables.has(table)) return 0;
      const row = db.prepare("SELECT COUNT(*) AS n FROM " + JSON.stringify(table)).get() as { n?: number | bigint } | undefined;
      return Number(row?.n ?? 0);
    };
    const counts: Partial<BackupCounts> = {
      conversations: count("conversations"),
      messages: count("messages"),
      media: count("media"),
      diaries: count("diaries"),
      calendar: count("calendar_items"),
      peers: count("peers"),
      moments: count("moments"),
      photos: count("photos"),
      stickers: count("stickers"),
      decoCustom: count("deco_custom"),
    };
    let mediaIds: string[] = [];
    if (tables.has("media")) {
      const mediaRows = db.prepare("SELECT id FROM media").all() as Array<{ id?: unknown }>;
      mediaIds = mediaRows.map((row) => String(row.id ?? "")).filter((id) => id.length > 0);
    }
    return { counts, mediaIds };
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError("备份中的数据库校验失败", 422, "db-invalid");
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

export class BackupService {
  readonly appVersion: string;
  private busy: "create" | "prepare" | null = null;
  private staged: { id: string; dir: string; summary: RestoreSummary } | null = null;
  private pending: PendingRestore | null;

  constructor(private readonly options: { paths: HostPaths; store: MessageStore; appVersion?: string }) {
    this.appVersion = options.appVersion ?? currentAppVersion();
    this.pending = readPendingRestore(options.paths);
  }

  private get paths(): HostPaths { return this.options.paths; }
  private get store(): MessageStore { return this.options.store; }

  status(): BackupStatusOutput {
    const dir = restoreDir(this.paths);
    let previous: string[] = [];
    try {
      previous = readdirSync(dir)
        .filter((name) => /^previous-[a-z0-9-]+$/.test(name))
        .sort()
        .reverse();
    } catch { previous = []; }
    const lastRestore = readJsonFile<BackupLastRestore>(path.join(dir, LAST_RESTORE_FILENAME));
    const lastError = readJsonFile<BackupLastError>(path.join(dir, LAST_ERROR_FILENAME));
    return {
      ok: true,
      busy: this.busy,
      pending: Boolean(this.pending ?? readPendingRestore(this.paths)),
      staged: this.staged ? { id: this.staged.id, summary: this.staged.summary } : null,
      lastRestore: lastRestore && typeof lastRestore.appliedAt === "number" ? lastRestore : null,
      lastError: lastError && typeof lastError.message === "string" ? lastError : null,
      previous,
      appVersion: this.appVersion,
    };
  }

  async create(input: BackupCreateInput = {}): Promise<BackupCreateOutput> {
    if (this.pending) throw new BackupError("已有待应用的恢复，请先重启鲸聊完成恢复", 409, "restore-pending");
    if (this.busy) throw new BackupError("另一个备份或恢复操作正在进行，请稍候", 409, "busy");
    const rawPassword = typeof input.password === "string" ? input.password : "";
    const encrypted = rawPassword.length > 0;
    if (encrypted) {
      const bytes = Buffer.byteLength(rawPassword, "utf8");
      if (bytes < 8) throw new BackupError("备份密码至少需要 8 个字符", 400, "weak-password");
      if (bytes > 1024) throw new BackupError("备份密码太长（最多 1024 字节）", 400, "weak-password");
    }
    if (!encrypted && input.includeApiKeys === true) {
      throw new BackupError("未加密备份不能包含 API 密钥，请先设置密码", 400, "insecure-option");
    }
    if (!encrypted && input.includeDeviceIdentity === true) {
      throw new BackupError("未加密备份不能包含设备身份与配对信息，请先设置密码", 400, "insecure-option");
    }
    const includeDeviceIdentity = encrypted && input.includeDeviceIdentity !== false;
    const includeApiKeys = encrypted && input.includeApiKeys === true;
    this.busy = "create";
    try {
      return await this.createInternal({
        password: encrypted ? rawPassword : undefined,
        includeDeviceIdentity,
        includeApiKeys,
      });
    } catch (error) {
      throw mapFormatError(error);
    } finally {
      this.busy = null;
    }
  }

  private async createInternal(options: {
    password?: string;
    includeDeviceIdentity: boolean;
    includeApiKeys: boolean;
  }): Promise<BackupCreateOutput> {
    const encrypted = Boolean(options.password);
    const created = new Date();
    const id = randomBytes(6).toString("hex");
    const stamp = formatStamp(created);
    const snapshotFile = path.join(this.paths.tmpDir, "snapshot-" + id + ".db");
    const archiveFile = path.join(this.paths.tmpDir, "backup-" + stamp + "-" + id + ".whalebackup");
    const warnings: string[] = [];
    const entries: Array<{ path: string; size: number; filePath?: string; data?: Buffer }> = [];
    let mediaIncluded = false;
    let settingsIncluded = false;
    let identityIncluded = false;
    let tlsIncluded = false;
    let apiKeysIncluded = false;
    let calendarIncluded = false;
    let finished = false;
    try {
      // 清掉上一次创建遗留的临时备份与快照；用户已经保存的备份不受影响。
      this.cleanupBackupTemp();
      mkdirSync(this.paths.tmpDir, { recursive: true, mode: 0o700 });
      // 1) 数据库一致性快照：VACUUM INTO 包含已提交的 WAL 页。
      const snapshot = this.store.snapshotTo(snapshotFile);
      entries.push({ path: "whalechat.db", size: snapshot.bytes, filePath: snapshotFile });
      // 2) 媒体：仅已发布的内容寻址文件（64 位小写 hex），跳过隐藏临时文件。
      const mediaFiles: string[] = [];
      try {
        for (const item of readdirSync(this.paths.mediaDir, { withFileTypes: true })) {
          if (!item.isFile() || item.isSymbolicLink()) continue;
          if (!/^[a-f0-9]{64}$/.test(item.name)) continue;
          mediaFiles.push(item.name);
        }
      } catch {
        throw new BackupError("读取媒体目录失败，无法创建完整备份", 500, "media-read");
      }
      mediaFiles.sort();
      for (const name of mediaFiles) {
        const full = path.join(this.paths.mediaDir, name);
        const info = statSync(full);
        entries.push({ path: "media/" + name, size: info.size, filePath: full });
      }
      mediaIncluded = true;
      const mediaSet = new Set(mediaFiles);
      const missingMedia = this.store.listMediaIds().filter((row) => !mediaSet.has(row.id));
      if (missingMedia.length > 0) {
        warnings.push("有 " + missingMedia.length + " 个媒体记录找不到对应文件，恢复后这些图片/语音/文件可能无法显示");
      }
      // 3) 设置：剥离任何 API 密钥字段；解析失败时跳过并告警。
      if (isRegularFile(this.paths.settingsPath)) {
        try {
          const sanitized = sanitizeSettingsForBackup(readFileSync(this.paths.settingsPath, "utf8"));
          if (sanitized !== null) {
            const buffer = Buffer.from(sanitized + "\n", "utf8");
            entries.push({ path: "settings.json", size: buffer.length, data: buffer });
            settingsIncluded = true;
          } else {
            warnings.push("settings.json 无法解析，本次备份未包含设置（恢复后使用默认设置）");
          }
        } catch {
          warnings.push("读取 settings.json 失败，本次备份未包含设置");
        }
      }
      // 4) 其他公开/配置类小文件。
      for (const name of ["theme.json", "calendar-holidays-cache.json"] as const) {
        const full = name === "theme.json" ? this.paths.themePath : path.join(this.paths.root, name);
        if (!isRegularFile(full)) continue;
        try {
          const buffer = readFileSync(full);
          entries.push({ path: name, size: buffer.length, data: buffer });
          if (name === "calendar-holidays-cache.json") calendarIncluded = true;
        } catch { warnings.push("读取 " + name + " 失败，已跳过"); }
      }
      // 5) 设备身份与 TLS（仅在加密且用户明确允许时）。
      if (options.includeDeviceIdentity) {
        const identityFile = this.paths.identityPath;
        if (isRegularFile(identityFile)) {
          entries.push({ path: "identity.key", size: statSync(identityFile).size, filePath: identityFile });
          identityIncluded = true;
        } else {
          warnings.push("未找到设备身份文件 identity.key，恢复后已配对手机需要重新扫码配对");
        }
        const tlsKey = path.join(this.paths.root, "host-tls.key.pem");
        const tlsCert = path.join(this.paths.root, "host-tls.cert.pem");
        if (isRegularFile(tlsKey) && isRegularFile(tlsCert)) {
          entries.push({ path: "host-tls.key.pem", size: statSync(tlsKey).size, filePath: tlsKey });
          entries.push({ path: "host-tls.cert.pem", size: statSync(tlsCert).size, filePath: tlsCert });
          tlsIncluded = true;
        } else {
          warnings.push("主机 TLS 证书/私钥不完整，未包含在备份中；恢复后手机需要重新扫码配对");
        }
      }
      // 6) API 密钥：仅加密且用户明确勾选时；默认永远不打包。
      if (options.includeApiKeys) {
        const keyFile = this.paths.deepseekKeyPath;
        if (isRegularFile(keyFile) && statSync(keyFile).size > 0) {
          entries.push({ path: "translation-deepseek.key", size: statSync(keyFile).size, filePath: keyFile });
          apiKeysIncluded = true;
          const bindingFile = keyFile + ".binding";
          if (isRegularFile(bindingFile)) {
            entries.push({ path: "translation-deepseek.key.binding", size: statSync(bindingFile).size, filePath: bindingFile });
          }
        } else {
          warnings.push("未找到 DeepSeek 翻译密钥，备份中不包含 API 密钥");
        }
      }
      const includes: BackupIncludes = {
        database: true,
        media: mediaIncluded,
        settings: settingsIncluded,
        deviceIdentity: identityIncluded || tlsIncluded,
        apiKeys: apiKeysIncluded,
        calendarCache: calendarIncluded,
      };
      const counts = this.store.dataCounts();
      const written = await writeBackupArchive({
        filePath: archiveFile,
        entries,
        ...(options.password ? { password: options.password } : {}),
        appVersion: this.appVersion,
        platform: process.platform,
        includes,
        summary: { counts, includes },
        warnings,
        createdAt: created.getTime(),
        chunkSize: BACKUP_CHUNK_SIZE,
      });
      finished = true;
      log(this.paths, "已创建完整备份 " + path.basename(archiveFile) + "（" + Math.round(written.bytes / 1024) + " KB，" + (encrypted ? "已加密" : "未加密") + "）");
      return {
        ok: true,
        file: path.basename(archiveFile),
        suggestedName: formatSuggestedName(created),
        bytes: written.bytes,
        sha256: written.sha256,
        encrypted,
        createdAt: created.getTime(),
        appVersion: this.appVersion,
        includes,
        counts,
        warnings,
      };
    } catch (error) {
      if (!finished) { try { rmSync(archiveFile, { force: true }); } catch { /* best effort */ } }
      throw mapFormatError(error);
    } finally {
      try { rmSync(snapshotFile, { force: true }); } catch { /* best effort */ }
    }
  }

  private cleanupBackupTemp(): void {
    try {
      for (const name of readdirSync(this.paths.tmpDir)) {
        if (/^backup-[a-z0-9-]+\.whalebackup$/.test(name) || /^snapshot-[a-z0-9]+\.db$/.test(name)) {
          try { rmSync(path.join(this.paths.tmpDir, name), { force: true }); } catch { /* best effort */ }
        }
      }
    } catch { /* tmp 目录不存在时忽略 */ }
  }

  inspect(file: unknown): BackupInspectOutput {
    const full = resolveTmpBackup(this.paths, file);
    let header: BackupHeader;
    try {
      header = readBackupInfo(full);
    } catch (error) {
      throw mapFormatError(error);
    }
    let compatible = true;
    let reason: string | undefined;
    try {
      assertBackupCompatible(header, this.appVersion);
    } catch (error) {
      if (error instanceof BackupFormatError) {
        compatible = false;
        reason = error.message;
      } else { throw error; }
    }
    return {
      ok: true,
      formatVersion: header.formatVersion,
      appVersion: header.appVersion,
      createdAt: header.createdAt,
      platform: header.platform,
      encrypted: header.encrypted,
      entries: header.entries.length,
      totalBytes: header.totalBytes,
      includes: header.includes,
      compatible,
      ...(reason ? { reason } : {}),
    };
  }

  async prepare(file: unknown, password?: unknown): Promise<BackupPrepareOutput> {
    if (this.pending) throw new BackupError("已有待应用的恢复，请先重启鲸聊完成恢复", 409, "restore-pending");
    if (this.busy) throw new BackupError("另一个备份或恢复操作正在进行，请稍候", 409, "busy");
    this.busy = "prepare";
    try {
      const full = resolveTmpBackup(this.paths, file);
      const fileName = path.basename(full);
      let header: BackupHeader;
      try {
        header = readBackupInfo(full);
        assertBackupCompatible(header, this.appVersion);
      } catch (error) {
        throw mapFormatError(error);
      }
      if (header.encrypted && (typeof password !== "string" || password.length === 0)) {
        throw new BackupError("此备份已加密，请输入密码", 422, "password-required");
      }
      const rawPassword = header.encrypted ? (password as string) : undefined;
      // 只丢弃旧的暂存；绝不触碰在线数据。
      this.discardStaged();
      const id = randomBytes(8).toString("hex");
      const stagingDir = path.join(restoreDir(this.paths), "staging-" + id);
      mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
      let verified: { header: BackupHeader; trailer: BackupTrailer; entries: BackupTrailerEntry[] };
      try {
        verified = await extractBackupArchive({ filePath: full, ...(rawPassword !== undefined ? { password: rawPassword } : {}), targetDir: stagingDir });
      } catch (error) {
        try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* best effort */ }
        throw mapFormatError(error);
      }
      try {
        // 空媒体目录也要保留（恢复后会替换现有 media/）。
        mkdirSync(path.join(stagingDir, "media"), { recursive: true, mode: 0o700 });
        const database = validateStagedDatabase(path.join(stagingDir, "whalechat.db"));
        const warnings = [...verified.trailer.warnings];
        let presentMedia = new Set<string>();
        try {
          presentMedia = new Set(readdirSync(path.join(stagingDir, "media")));
        } catch { /* 空 */ }
        const missing = database.mediaIds.filter((mediaId) => !presentMedia.has(mediaId));
        if (missing.length > 0) {
          warnings.push("备份中的数据库有 " + missing.length + " 个媒体记录缺少对应文件，恢复后这些媒体可能无法显示");
        }
        const includes = verified.header.includes;
        const summary: RestoreSummary = {
          backupFileName: fileName,
          createdAt: verified.header.createdAt,
          appVersion: verified.header.appVersion,
          platform: verified.header.platform,
          encrypted: verified.header.encrypted,
          includes,
          entries: verified.header.entries.length,
          totalBytes: verified.header.totalBytes,
          counts: database.counts,
          warnings,
        };
        this.staged = { id, dir: stagingDir, summary };
        // 校验通过后，删除临时输入副本以节省磁盘（失败时保留以便重试密码/重新选择）。
        try { rmSync(full, { force: true }); } catch { /* best effort */ }
        log(this.paths, "备份校验通过，已暂存待恢复（未改动现有数据）");
        return { ok: true, stagingId: id, summary };
      } catch (error) {
        try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* best effort */ }
        if (error instanceof BackupError) throw error;
        throw new BackupError("备份校验失败：" + (error instanceof Error ? error.message : String(error)), 422, "corrupt");
      }
    } finally {
      this.busy = null;
    }
  }

  confirm(stagingId: unknown): { ok: true; restartRequired: true } {
    if (this.busy) throw new BackupError("另一个备份或恢复操作正在进行，请稍候", 409, "busy");
    if (typeof stagingId !== "string" || !stagingId) throw new BackupError("恢复暂存参数无效", 400, "bad-staging");
    if (this.pending) throw new BackupError("已有待应用的恢复，请先重启鲸聊完成恢复", 409, "restore-pending");
    const staged = this.staged;
    if (!staged || staged.id !== stagingId) {
      throw new BackupError("恢复暂存已失效，请重新选择备份并校验", 409, "no-staged");
    }
    if (!isRegularFile(path.join(staged.dir, "whalechat.db"))) {
      throw new BackupError("恢复暂存数据不完整，请重新选择备份并校验", 409, "no-staged");
    }
    const pending: PendingRestore = {
      id: staged.id,
      stagingDir: "staging-" + staged.id,
      createdAt: Date.now(),
      backup: {
        createdAt: staged.summary.createdAt,
        appVersion: staged.summary.appVersion,
        platform: staged.summary.platform,
      },
    };
    const dir = restoreDir(this.paths);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeJsonAtomic(path.join(dir, PENDING_FILENAME), pending);
    this.pending = pending;
    this.staged = null;
    log(this.paths, "已确认恢复；等待鲸聊重启后在启动阶段换入（当前数据保留到 restore/previous-*）");
    return { ok: true, restartRequired: true };
  }

  cancel(stagingId?: unknown): { ok: true } {
    if (this.busy) throw new BackupError("备份/恢复操作正在进行，请稍候", 409, "busy");
    const dir = restoreDir(this.paths);
    const pending = this.pending ?? readPendingRestore(this.paths);
    const id = typeof stagingId === "string" ? stagingId : "";
    if (pending && (!id || id === pending.id)) {
      try { rmSync(path.join(dir, PENDING_FILENAME), { force: true }); } catch { /* best effort */ }
      try { rmSync(path.join(dir, pending.stagingDir), { recursive: true, force: true }); } catch { /* best effort */ }
      this.pending = null;
    }
    if (this.staged && (!id || id === this.staged.id)) {
      try { rmSync(this.staged.dir, { recursive: true, force: true }); } catch { /* best effort */ }
      this.staged = null;
    }
    if (!id) {
      this.discardStaged();
      try { rmSync(path.join(dir, PENDING_FILENAME), { force: true }); } catch { /* best effort */ }
      this.pending = null;
      cleanupOrphanStaging(this.paths);
    }
    return { ok: true };
  }

  discard(file: unknown): { ok: true } {
    const full = resolveTmpBackup(this.paths, file);
    try { rmSync(full, { force: true }); } catch { /* best effort */ }
    return { ok: true };
  }

  private discardStaged(): void {
    if (this.staged) {
      try { rmSync(this.staged.dir, { recursive: true, force: true }); } catch { /* best effort */ }
      this.staged = null;
    }
    // 清理未被确认的 staging 残留（不影响 pending 对应的目录）。
    const pending = this.pending ?? readPendingRestore(this.paths);
    const dir = restoreDir(this.paths);
    try {
      for (const name of readdirSync(dir)) {
        if (!STAGING_PATTERN.test(name)) continue;
        if (pending && pending.stagingDir === name) continue;
        try { rmSync(path.join(dir, name), { recursive: true, force: true }); } catch { /* best effort */ }
      }
    } catch { /* ignore */ }
  }
}

function prunePrevious(dir: string, keep: number): void {
  let names: string[] = [];
  try { names = readdirSync(dir).filter((name) => /^previous-[a-z0-9-]+$/.test(name)).sort().reverse(); } catch { return; }
  for (const name of names.slice(keep)) {
    try { rmSync(path.join(dir, name), { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

function recordLastError(paths: HostPaths, message: string): void {
  try { writeJsonAtomic(path.join(restoreDir(paths), LAST_ERROR_FILENAME), { at: Date.now(), message }); } catch { /* best effort */ }
}

/**
 * 在 Host 启动早期、打开数据库之前调用：应用待处理的恢复。
 *
 * - 先写出恢复前备份：当前受管数据被移到 restore/previous-<时间>/；
 * - 再把已校验的 staging 换入；每个槽位可幂等重入（用文件系统状态当 journal），崩溃后重试可继续；
 * - 任何失败尝试回滚；回滚成功则保留旧数据并放弃本次恢复；回滚失败才抛出（阻止在未知状态下启动 Host）。
 */
export function applyPendingRestore(paths: HostPaths): BackupLastRestore | null {
  const dir = restoreDir(paths);
  const pendingPath = path.join(dir, PENDING_FILENAME);
  const pending = readPendingRestore(paths);
  if (!pending) {
    cleanupOrphanStaging(paths);
    return null;
  }
  const staging = path.join(dir, pending.stagingDir);
  const stagingDb = path.join(staging, "whalechat.db");
  const abort = (message: string): null => {
    log(paths, "恢复未应用：" + message + "；现有数据保持不变");
    try { rmSync(pendingPath, { force: true }); } catch { /* best effort */ }
    try { rmSync(staging, { recursive: true, force: true }); } catch { /* best effort */ }
    recordLastError(paths, message);
    return null;
  };
  if (!isDirectory(staging) || !isRegularFile(stagingDb)) {
    return abort("恢复暂存数据不完整，本次恢复已取消");
  }
  let stagingNames: string[];
  try { stagingNames = readdirSync(staging); } catch { return abort("无法读取恢复暂存目录"); }
  const allowed = new Set<string>(["whalechat.db", "media", ...OPTIONAL_TOP_LEVEL]);
  const unexpected = stagingNames.filter((name) => !allowed.has(name));
  if (unexpected.length > 0) {
    return abort("恢复暂存目录包含未知条目（" + unexpected.slice(0, 3).join(", ") + "）");
  }
  const slots: string[] = [];
  if (stagingNames.includes("whalechat.db")) slots.push("whalechat.db");
  if (stagingNames.includes("media")) slots.push("media");
  for (const name of OPTIONAL_TOP_LEVEL) {
    if (stagingNames.includes(name)) slots.push(name);
  }
  if (!slots.includes("whalechat.db")) return abort("恢复暂存中缺少数据库文件");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = formatStamp();
  let previousName = "previous-" + stamp;
  let suffix = 1;
  while (existsSync(path.join(dir, previousName))) {
    suffix += 1;
    previousName = "previous-" + stamp + "-" + suffix;
  }
  const previousDir = path.join(dir, previousName);
  mkdirSync(previousDir, { recursive: true, mode: 0o700 });
  log(paths, "开始应用恢复：现有数据将保留到 restore/" + previousName);
  const applied: string[] = [];
  const move = (from: string, to: string): void => { renameSync(from, to); };
  const swapSlot = (slot: string): void => {
    const live = path.join(paths.root, slot);
    const staged = path.join(staging, slot);
    const previous = path.join(previousDir, slot);
    if (!existsSync(staged)) return;
    if (slot === "whalechat.db") {
      // 旧库的 WAL/SHM 必须一起移走，否则新库会配到旧 WAL。
      for (const sidecar of ["whalechat.db-wal", "whalechat.db-shm"]) {
        const liveSidecar = path.join(paths.root, sidecar);
        const previousSidecar = path.join(previousDir, sidecar);
        if (existsSync(liveSidecar) && !existsSync(previousSidecar)) {
          try { move(liveSidecar, previousSidecar); } catch { /* 可能已移走 */ }
        }
      }
    }
    if (existsSync(live)) {
      if (existsSync(previous)) {
        // 幂等重入的极端情形：旧副本已在 previous，当前 live 是这次恢复写入的新副本；挪回暂存避免覆盖旧备份。
        const displaced = path.join(staging, ".displaced-" + slot);
        try { rmSync(displaced, { recursive: true, force: true }); } catch { /* best effort */ }
        move(live, displaced);
      } else {
        move(live, previous);
      }
    }
    move(staged, live);
  };
  let failure: unknown = null;
  for (const slot of slots) {
    applied.push(slot);
    try {
      swapSlot(slot);
    } catch (error) {
      failure = error;
      break;
    }
  }
  if (failure) {
    log(paths, "恢复换入失败，正在回滚：" + String(failure));
    let rollbackOk = true;
    for (const slot of [...applied].reverse()) {
      try {
        const live = path.join(paths.root, slot);
        const previous = path.join(previousDir, slot);
        if (!existsSync(previous)) continue;
        if (existsSync(live)) {
          const keep = path.join(staging, ".rollback-" + slot);
          try { rmSync(keep, { recursive: true, force: true }); } catch { /* best effort */ }
          move(live, keep);
        }
        move(previous, live);
        if (slot === "whalechat.db") {
          for (const sidecar of ["whalechat.db-wal", "whalechat.db-shm"]) {
            const previousSidecar = path.join(previousDir, sidecar);
            if (existsSync(previousSidecar)) {
              try { move(previousSidecar, path.join(paths.root, sidecar)); } catch { /* best effort */ }
            }
          }
        }
      } catch (rollbackError) {
        rollbackOk = false;
        log(paths, "恢复回滚失败（" + slot + "）：" + String(rollbackError));
      }
    }
    if (!rollbackOk) {
      log(paths, "恢复回滚不完整，保留 pending 以便下次启动重试；阻止 Host 启动以避免使用不一致的数据");
      throw new Error("数据恢复换入失败且回滚不完整，请停止使用并保留 restore/ 目录以便排查");
    }
    try { rmSync(previousDir, { recursive: true, force: true }); } catch { /* best effort */ }
    return abort("恢复换入失败，已回滚并保留原有数据");
  }
  const last: BackupLastRestore = {
    appliedAt: Date.now(),
    previousDir: previousName,
    ...(typeof pending.backup.createdAt === "number" ? { backupCreatedAt: pending.backup.createdAt } : {}),
    ...(typeof pending.backup.appVersion === "string" ? { backupAppVersion: pending.backup.appVersion } : {}),
  };
  // 先写完成记录，再移除 pending；即使此刻崩溃，下次启动重入时 staging 已空，会直接记为完成。
  writeJsonAtomic(path.join(dir, LAST_RESTORE_FILENAME), last);
  try { rmSync(pendingPath, { force: true }); } catch { /* best effort */ }
  try { rmSync(staging, { recursive: true, force: true }); } catch { /* best effort */ }
  try { rmSync(path.join(dir, LAST_ERROR_FILENAME), { force: true }); } catch { /* best effort */ }
  prunePrevious(dir, PREVIOUS_KEEP);
  log(paths, "恢复已应用；恢复前的数据保留在 restore/" + previousName);
  return last;
}
