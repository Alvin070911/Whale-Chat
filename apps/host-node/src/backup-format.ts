import {
  createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt, timingSafeEqual,
} from "node:crypto";
import {
  closeSync, fsyncSync, mkdirSync, openSync, readSync, rmSync, statSync, writeSync,
} from "node:fs";
import path from "node:path";

/**
 * 鲸聊完整备份包（单文件 .whalebackup）的容器格式。
 *
 * 布局：
 *   "WHALEBK1" | u32be headerLen | header JSON
 *   | 按 header.entries 顺序排列的条目数据（每个条目按 chunkSize 分块；加密时每块附 16B GCM tag）
 *   | u32be trailerLen | trailer（加密时由 GCM 保护）
 *
 * 安全属性：
 * - 加密备份使用 scrypt 派生 256-bit 密钥 + AES-256-GCM 分块认证加密；
 * - header 中的 HMAC verifier 让错误密码在任何数据落盘前失败；
 * - 每个条目 SHA-256 记录在认证过的 trailer 中，读取时逐条校验；
 * - 头/尾/条目名/大小/版本均按不可信输入严格校验（白名单、上限、去重）。
 * - 未加密备份不提供机密性和真实性保护，只做损坏检测；调用方不得在其中包含密钥。
 */
export const BACKUP_MAGIC = Buffer.from("WHALEBK1", "ascii");
export const BACKUP_FORMAT_VERSION = 1;
export const BACKUP_EXTENSION = ".whalebackup";
export const BACKUP_CHUNK_SIZE = 1024 * 1024;
const MIN_CHUNK_SIZE = 1024;
const MAX_CHUNK_SIZE = 8 * 1024 * 1024;
const MAX_HEADER_BYTES = 8 * 1024 * 1024;
const MAX_TRAILER_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 500_000;
const MAX_ENTRY_BYTES = 100 * 1024 * 1024 * 1024;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024 * 1024;
const SALT_BYTES = 32;
const KEY_BYTES = 32;
const GCM_TAG_BYTES = 16;
const NONCE_BYTES = 12;
const NONCE_PREFIX_BYTES = 8;
const SCRYPT_N = 1 << 17;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const MIN_SCRYPT_N = 1 << 14;
const MAX_SCRYPT_N = 1 << 20;
const MAX_SCRYPT_MEMORY = 512 * 1024 * 1024;
const VERIFIER_LABEL = "whale-backup-verifier-v1:";
const MIN_PASSWORD_BYTES = 8;
const MAX_PASSWORD_BYTES = 1024;

const MEDIA_NAME = /^[a-f0-9]{64}$/;
const SIMPLE_ENTRY_PATHS = new Set([
  "whalechat.db",
  "settings.json",
  "theme.json",
  "identity.key",
  "host-tls.key.pem",
  "host-tls.cert.pem",
  "translation-deepseek.key",
  "translation-deepseek.key.binding",
  "calendar-holidays-cache.json",
]);

export type BackupFormatErrorCode = "password" | "corrupt" | "version" | "limit";

/** 备份格式错误：格式层只抛这一类；由上层映射为 HTTP 状态。 */
export class BackupFormatError extends Error {
  constructor(message: string, readonly code: BackupFormatErrorCode) {
    super(message);
    this.name = "BackupFormatError";
  }
}

export interface BackupIncludes {
  database: boolean;
  media: boolean;
  settings: boolean;
  deviceIdentity: boolean;
  apiKeys: boolean;
  calendarCache: boolean;
}

export interface BackupCounts {
  conversations: number;
  messages: number;
  media: number;
  diaries: number;
  calendar: number;
  peers: number;
  moments: number;
  photos: number;
  stickers: number;
  decoCustom: number;
}

export interface BackupSummary {
  counts: Partial<BackupCounts>;
  includes: BackupIncludes;
}

export interface BackupEntryDirectoryItem {
  path: string;
  size: number;
}

export interface BackupKdf {
  name: "scrypt";
  N: number;
  r: number;
  p: number;
  dkLen: number;
  salt: string;
}

export interface BackupCipherInfo {
  name: "aes-256-gcm";
  chunkSize: number;
  tagLength: number;
  noncePrefix: string;
}

export interface BackupHeader {
  format: "whale-backup";
  formatVersion: number;
  appVersion: string;
  createdAt: number;
  platform: string;
  encrypted: boolean;
  kdf?: BackupKdf;
  cipher?: BackupCipherInfo;
  verifier?: string;
  entries: BackupEntryDirectoryItem[];
  totalBytes: number;
  includes: BackupIncludes;
}

export interface BackupTrailerEntry { path: string; size: number; sha256: string; }
export interface BackupTrailer {
  entries: BackupTrailerEntry[];
  warnings: string[];
  summary: BackupSummary;
}

/** 写入来源：内存 Buffer 或磁盘文件；size 必须与真实字节数一致。 */
export interface BackupArchiveSource {
  path: string;
  size: number;
  data?: Buffer;
  filePath?: string;
}

export interface WriteBackupOptions {
  filePath: string;
  entries: BackupArchiveSource[];
  /** 非空字符串表示加密；至少 8 个 UTF-8 字节。 */
  password?: string;
  appVersion: string;
  platform: string;
  includes: BackupIncludes;
  summary: BackupSummary;
  warnings?: string[];
  createdAt?: number;
  /** 测试用：可缩小分块；生产固定 1 MiB。 */
  chunkSize?: number;
}

export interface WriteBackupResult {
  bytes: number;
  sha256: string;
  header: BackupHeader;
  trailer: BackupTrailer;
}

export interface VerifiedBackup {
  header: BackupHeader;
  trailer: BackupTrailer;
  entries: BackupTrailerEntry[];
}

/** 允许进入备份包的条目路径白名单；其余一律拒绝。 */
export function isValidBackupEntryPath(entryPath: string): boolean {
  if (SIMPLE_ENTRY_PATHS.has(entryPath)) return true;
  if (entryPath.startsWith("media/")) return MEDIA_NAME.test(entryPath.slice("media/".length));
  return false;
}

export function compareAppVersions(a: string, b: string): number {
  const parse = (value: string): number[] =>
    String(value).trim().replace(/^v/i, "").split(/[-+]/)[0]!.split(".").map((part) => {
      const parsed = Number.parseInt(part, 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    });
  const left = parse(a);
  const right = parse(b);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

const VERSION_PATTERN = /^\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z.-]+)?$/;

/** 校验备份版本与当前应用是否兼容：只拒绝“备份比当前应用更新”的情况。 */
export function assertBackupCompatible(header: BackupHeader, currentAppVersion: string): void {
  if (header.formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new BackupFormatError("不支持的备份格式版本，请升级鲸聊后再恢复", "version");
  }
  if (!VERSION_PATTERN.test(header.appVersion)) {
    throw new BackupFormatError("备份文件中的应用版本信息无效", "corrupt");
  }
  if (compareAppVersions(header.appVersion, currentAppVersion) > 0) {
    throw new BackupFormatError(
      "备份来自更新版本的鲸聊（" + header.appVersion + "），请先升级鲸聊后再恢复",
      "version",
    );
  }
}

function sha256(data: Buffer | string): Buffer {
  return createHash("sha256").update(data).digest();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateIncludes(raw: unknown): BackupIncludes {
  if (!isPlainObject(raw)) throw new BackupFormatError("备份文件头缺少内容清单", "corrupt");
  const pick = (key: keyof BackupIncludes): boolean => raw[key] === true;
  return {
    database: pick("database"),
    media: pick("media"),
    settings: pick("settings"),
    deviceIdentity: pick("deviceIdentity"),
    apiKeys: pick("apiKeys"),
    calendarCache: pick("calendarCache"),
  };
}

function validateKdf(raw: unknown): BackupKdf {
  if (!isPlainObject(raw) || raw.name !== "scrypt") throw new BackupFormatError("备份加密参数无效", "corrupt");
  const N = raw.N;
  const r = raw.r;
  const p = raw.p;
  const dkLen = raw.dkLen;
  const salt = raw.salt;
  if (typeof N !== "number" || typeof r !== "number" || typeof p !== "number" || typeof dkLen !== "number") {
    throw new BackupFormatError("备份加密参数无效", "corrupt");
  }
  if (!Number.isInteger(N) || N < MIN_SCRYPT_N || N > MAX_SCRYPT_N || (N & (N - 1)) !== 0) {
    throw new BackupFormatError("备份加密参数超出支持范围", "corrupt");
  }
  if (!Number.isInteger(r) || r < 1 || r > 16 || !Number.isInteger(p) || p < 1 || p > 4) {
    throw new BackupFormatError("备份加密参数超出支持范围", "corrupt");
  }
  if (dkLen !== KEY_BYTES) throw new BackupFormatError("备份加密参数无效", "corrupt");
  if (128 * N * r > MAX_SCRYPT_MEMORY) throw new BackupFormatError("备份加密参数超出支持范围", "corrupt");
  if (typeof salt !== "string") throw new BackupFormatError("备份加密参数无效", "corrupt");
  let saltBytes: Buffer;
  try { saltBytes = Buffer.from(salt, "base64"); } catch { throw new BackupFormatError("备份加密参数无效", "corrupt"); }
  if (saltBytes.length < 16 || saltBytes.length > 64) throw new BackupFormatError("备份加密参数无效", "corrupt");
  return { name: "scrypt", N, r, p, dkLen, salt };
}

function validateCipher(raw: unknown): BackupCipherInfo {
  if (!isPlainObject(raw) || raw.name !== "aes-256-gcm") throw new BackupFormatError("备份加密算法无效", "corrupt");
  const chunkSize = raw.chunkSize;
  const tagLength = raw.tagLength;
  const noncePrefix = raw.noncePrefix;
  if (typeof chunkSize !== "number" || !Number.isInteger(chunkSize) || chunkSize < MIN_CHUNK_SIZE || chunkSize > MAX_CHUNK_SIZE) {
    throw new BackupFormatError("备份分块参数无效", "corrupt");
  }
  if (tagLength !== GCM_TAG_BYTES) throw new BackupFormatError("备份认证标签参数无效", "corrupt");
  if (typeof noncePrefix !== "string") throw new BackupFormatError("备份随机数参数无效", "corrupt");
  let prefix: Buffer;
  try { prefix = Buffer.from(noncePrefix, "base64"); } catch { throw new BackupFormatError("备份随机数参数无效", "corrupt"); }
  if (prefix.length !== NONCE_PREFIX_BYTES) throw new BackupFormatError("备份随机数参数无效", "corrupt");
  return { name: "aes-256-gcm", chunkSize, tagLength, noncePrefix };
}

function validateHeader(raw: unknown): BackupHeader {
  if (!isPlainObject(raw)) throw new BackupFormatError("备份文件头无效", "corrupt");
  if (raw.format !== "whale-backup") throw new BackupFormatError("不是鲸聊完整备份文件", "corrupt");
  if (raw.formatVersion !== BACKUP_FORMAT_VERSION) {
    if (typeof raw.formatVersion === "number" && raw.formatVersion > BACKUP_FORMAT_VERSION) {
      throw new BackupFormatError("不支持的备份格式版本，请升级鲸聊后再恢复", "version");
    }
    throw new BackupFormatError("备份格式版本无效", "corrupt");
  }
  if (typeof raw.appVersion !== "string" || raw.appVersion.length === 0 || raw.appVersion.length > 64) {
    throw new BackupFormatError("备份文件中的应用版本信息无效", "corrupt");
  }
  if (typeof raw.createdAt !== "number" || !Number.isFinite(raw.createdAt) || raw.createdAt <= 0) {
    throw new BackupFormatError("备份创建时间无效", "corrupt");
  }
  if (typeof raw.platform !== "string" || raw.platform.length > 32) {
    throw new BackupFormatError("备份平台信息无效", "corrupt");
  }
  if (typeof raw.encrypted !== "boolean") throw new BackupFormatError("备份加密标记无效", "corrupt");
  const encrypted = raw.encrypted;
  if (encrypted) {
    validateKdf(raw.kdf);
    validateCipher(raw.cipher);
    if (typeof raw.verifier !== "string") throw new BackupFormatError("备份密码校验信息缺失", "corrupt");
    let verifierBytes: Buffer;
    try { verifierBytes = Buffer.from(raw.verifier, "base64"); } catch { throw new BackupFormatError("备份密码校验信息无效", "corrupt"); }
    if (verifierBytes.length !== 32) throw new BackupFormatError("备份密码校验信息无效", "corrupt");
  } else if (raw.kdf !== undefined || raw.cipher !== undefined || raw.verifier !== undefined) {
    throw new BackupFormatError("未加密备份不应包含加密参数", "corrupt");
  }
  if (!Array.isArray(raw.entries) || raw.entries.length === 0 || raw.entries.length > MAX_ENTRIES) {
    throw new BackupFormatError("备份条目清单无效", "corrupt");
  }
  const seen = new Set<string>();
  let total = 0;
  for (const item of raw.entries) {
    if (!isPlainObject(item) || typeof item.path !== "string" || !isValidBackupEntryPath(item.path)) {
      throw new BackupFormatError("备份包含不允许的条目路径", "corrupt");
    }
    if (typeof item.size !== "number" || !Number.isInteger(item.size) || item.size < 0 || item.size > MAX_ENTRY_BYTES) {
      throw new BackupFormatError("备份条目大小无效", "corrupt");
    }
    if (seen.has(item.path)) throw new BackupFormatError("备份条目重复", "corrupt");
    seen.add(item.path);
    total += item.size;
    if (!Number.isSafeInteger(total) || total > MAX_TOTAL_BYTES) {
      throw new BackupFormatError("备份内容超出大小上限", "limit");
    }
  }
  if (typeof raw.totalBytes !== "number" || raw.totalBytes !== total) {
    throw new BackupFormatError("备份条目总大小不一致", "corrupt");
  }
  validateIncludes(raw.includes);
  return raw as unknown as BackupHeader;
}

function readExact(fd: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    let read = 0;
    try { read = readSync(fd, buffer, offset, length - offset, null); } catch { read = 0; }
    if (read <= 0) throw new BackupFormatError("备份文件不完整或已损坏", "corrupt");
    offset += read;
  }
  return buffer;
}

function readHeaderFromFd(fd: number): { header: BackupHeader; headerBytes: Buffer; headerHash: Buffer } {
  const magic = readExact(fd, BACKUP_MAGIC.length);
  if (!magic.equals(BACKUP_MAGIC)) throw new BackupFormatError("不是鲸聊完整备份文件", "corrupt");
  const lengthBytes = readExact(fd, 4);
  const headerLength = lengthBytes.readUInt32BE(0);
  if (headerLength <= 0 || headerLength > MAX_HEADER_BYTES) throw new BackupFormatError("备份文件头无效", "corrupt");
  const headerBytes = readExact(fd, headerLength);
  let parsed: unknown;
  try { parsed = JSON.parse(headerBytes.toString("utf8")); } catch { throw new BackupFormatError("备份文件头不是有效 JSON", "corrupt"); }
  const header = validateHeader(parsed);
  return { header, headerBytes, headerHash: sha256(headerBytes) };
}

/** 只读解析公共头（不验证密码、不读取条目数据）。 */
export function readBackupInfo(filePath: string): BackupHeader {
  const fd = openSync(filePath, "r");
  try {
    return readHeaderFromFd(fd).header;
  } finally {
    closeSync(fd);
  }
}

function deriveKey(password: string, kdf: BackupKdf): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const salt = Buffer.from(kdf.salt, "base64");
    const maxmem = 128 * kdf.N * kdf.r + 32 * 1024 * 1024;
    try {
      scrypt(password, salt, kdf.dkLen, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem }, (error, derived) => {
        if (error) reject(new BackupFormatError("备份加密参数无效", "corrupt"));
        else resolve(derived as Buffer);
      });
    } catch {
      reject(new BackupFormatError("备份加密参数无效", "corrupt"));
    }
  });
}

function headerVerifier(key: Buffer, header: BackupHeader): Buffer {
  const baseJson = JSON.stringify({ ...header, verifier: "" });
  return createHmac("sha256", key).update(VERIFIER_LABEL).update(baseJson, "utf8").digest();
}

/** 校验密码并返回派生密钥；错误密码在这里失败（尚未读取任何条目）。 */
async function unlockBackup(header: BackupHeader, password: string | undefined): Promise<Buffer> {
  if (!header.encrypted) return Buffer.alloc(0);
  if (typeof password !== "string" || password.length === 0) {
    throw new BackupFormatError("此备份已加密，请输入密码", "password");
  }
  if (Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES) {
    throw new BackupFormatError("密码错误或备份文件已损坏", "password");
  }
  const key = await deriveKey(password, header.kdf!);
  const expected = headerVerifier(key, header);
  const stored = Buffer.from(header.verifier ?? "", "base64");
  if (stored.length !== expected.length || !timingSafeEqual(stored, expected)) {
    throw new BackupFormatError("密码错误或备份文件已损坏", "password");
  }
  return key;
}

function makeNonce(prefix: Buffer, counter: number): Buffer {
  const nonce = Buffer.alloc(NONCE_BYTES);
  prefix.copy(nonce, 0);
  nonce.writeUInt32BE(counter, NONCE_PREFIX_BYTES);
  return nonce;
}

function chunkAad(headerHash: Buffer, entryIndex: number, chunkIndex: number, counter: number, last: boolean): Buffer {
  const meta = Buffer.alloc(13);
  meta.writeUInt32BE(entryIndex, 0);
  meta.writeUInt32BE(chunkIndex, 4);
  meta.writeUInt32BE(counter, 8);
  meta.writeUInt8(last ? 1 : 0, 12);
  return Buffer.concat([headerHash, meta]);
}

function trailerAad(headerHash: Buffer, counter: number): Buffer {
  const meta = Buffer.alloc(13);
  meta.writeUInt32BE(0xffffffff, 0);
  meta.writeUInt32BE(0xffffffff, 4);
  meta.writeUInt32BE(counter, 8);
  meta.writeUInt8(1, 12);
  return Buffer.concat([headerHash, meta]);
}

function encryptChunk(key: Buffer, prefix: Buffer, counter: number, plain: Buffer, aad: Buffer): Buffer {
  const cipher = createCipheriv("aes-256-gcm", key, makeNonce(prefix, counter));
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([ciphertext, cipher.getAuthTag()]);
}

function decryptChunk(key: Buffer, prefix: Buffer, counter: number, stored: Buffer, aad: Buffer): Buffer {
  if (stored.length < GCM_TAG_BYTES) throw new BackupFormatError("备份文件不完整或已损坏", "corrupt");
  const ciphertext = stored.subarray(0, stored.length - GCM_TAG_BYTES);
  const tag = stored.subarray(stored.length - GCM_TAG_BYTES);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, makeNonce(prefix, counter));
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new BackupFormatError("备份文件已损坏（认证校验失败）", "corrupt");
  }
}

function* sourceChunks(entry: BackupArchiveSource, chunkSize: number): Generator<Buffer> {
  if (entry.data) {
    if (entry.data.length !== entry.size) {
      throw new BackupFormatError("备份条目大小与内容不一致：" + entry.path, "corrupt");
    }
    for (let offset = 0; offset < entry.data.length; offset += chunkSize) {
      yield entry.data.subarray(offset, Math.min(offset + chunkSize, entry.data.length));
    }
    return;
  }
  if (!entry.filePath) throw new BackupFormatError("备份条目缺少内容来源：" + entry.path, "corrupt");
  const info = statSync(entry.filePath);
  if (!info.isFile()) throw new BackupFormatError("备份条目来源不是普通文件：" + entry.path, "corrupt");
  if (info.size !== entry.size) {
    throw new BackupFormatError("备份条目在打包过程中发生变化：" + entry.path, "corrupt");
  }
  const fd = openSync(entry.filePath, "r");
  try {
    let remaining = entry.size;
    while (remaining > 0) {
      const take = Math.min(chunkSize, remaining);
      const buffer = Buffer.alloc(take);
      let offset = 0;
      while (offset < take) {
        const read = readSync(fd, buffer, offset, take - offset, null);
        if (read <= 0) throw new BackupFormatError("备份条目在打包过程中被截断：" + entry.path, "corrupt");
        offset += read;
      }
      remaining -= take;
      yield buffer;
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * 写出完整备份包。header 先写（条目清单与大小为已知值）；每个条目边读边哈希边加密；
 * 尾部记录每文件 SHA-256、告警与汇总，并受 GCM 保护（加密时）。
 * 失败时删除半成品文件。
 */
export async function writeBackupArchive(options: WriteBackupOptions): Promise<WriteBackupResult> {
  const {
    filePath, entries, password, appVersion, platform, includes, summary,
    warnings = [], createdAt = Date.now(), chunkSize = BACKUP_CHUNK_SIZE,
  } = options;
  const encrypted = typeof password === "string" && password.length > 0;
  if (encrypted) {
    const bytes = Buffer.byteLength(password!, "utf8");
    if (bytes < MIN_PASSWORD_BYTES) throw new BackupFormatError("备份密码至少需要 8 个字符", "password");
    if (bytes > MAX_PASSWORD_BYTES) throw new BackupFormatError("备份密码太长", "password");
    if (!Number.isInteger(chunkSize) || chunkSize < MIN_CHUNK_SIZE || chunkSize > MAX_CHUNK_SIZE) {
      throw new BackupFormatError("备份分块大小无效", "corrupt");
    }
  }
  if (!VERSION_PATTERN.test(appVersion)) throw new BackupFormatError("当前应用版本号无效", "version");
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_ENTRIES) {
    throw new BackupFormatError("备份条目数量无效", "limit");
  }
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const entry of entries) {
    if (!isValidBackupEntryPath(entry.path)) throw new BackupFormatError("不支持备份该条目：" + entry.path, "corrupt");
    if (!Number.isInteger(entry.size) || entry.size < 0 || entry.size > MAX_ENTRY_BYTES) {
      throw new BackupFormatError("备份条目大小无效：" + entry.path, "corrupt");
    }
    if (seen.has(entry.path)) throw new BackupFormatError("备份条目重复：" + entry.path, "corrupt");
    seen.add(entry.path);
    totalBytes += entry.size;
    if (!Number.isSafeInteger(totalBytes) || totalBytes > MAX_TOTAL_BYTES) {
      throw new BackupFormatError("备份内容超出大小上限", "limit");
    }
  }
  let key: Buffer | null = null;
  let kdf: BackupKdf | undefined;
  let cipher: BackupCipherInfo | undefined;
  if (encrypted) {
    const salt = randomBytes(SALT_BYTES);
    kdf = { name: "scrypt", N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, dkLen: KEY_BYTES, salt: salt.toString("base64") };
    key = await deriveKey(password!, kdf);
    cipher = {
      name: "aes-256-gcm",
      chunkSize,
      tagLength: GCM_TAG_BYTES,
      noncePrefix: randomBytes(NONCE_PREFIX_BYTES).toString("base64"),
    };
  }
  const header: BackupHeader = {
    format: "whale-backup",
    formatVersion: BACKUP_FORMAT_VERSION,
    appVersion,
    createdAt,
    platform,
    encrypted,
    ...(encrypted ? { kdf, cipher, verifier: "" } : {}),
    entries: entries.map((entry) => ({ path: entry.path, size: entry.size })),
    totalBytes,
    includes,
  };
  if (encrypted && key) {
    header.verifier = headerVerifier(key, header).toString("base64");
  }
  const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
  if (headerBytes.length > MAX_HEADER_BYTES) throw new BackupFormatError("备份文件头过大", "limit");
  const headerHash = sha256(headerBytes);
  const counterLimit = 0xffffffff;
  let counter = 0;
  const trailerEntries: BackupTrailerEntry[] = [];
  const fd = openSync(filePath, "wx", 0o600);
  const fileHash = createHash("sha256");
  let finished = false;
  try {
    const writeAll = (data: Buffer): void => {
      fileHash.update(data);
      let offset = 0;
      while (offset < data.length) {
        const written = writeSync(fd, data, offset, data.length - offset);
        if (written <= 0) throw new BackupFormatError("写入备份文件失败", "corrupt");
        offset += written;
      }
    };
    const lengthPrefix = (value: number): Buffer => {
      const buffer = Buffer.alloc(4);
      buffer.writeUInt32BE(value >>> 0, 0);
      return buffer;
    };
    writeAll(BACKUP_MAGIC);
    writeAll(lengthPrefix(headerBytes.length));
    writeAll(headerBytes);
    for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
      const entry = entries[entryIndex]!;
      const entryHash = createHash("sha256");
      let chunkIndex = 0;
      let written = 0;
      for (const plain of sourceChunks(entry, encrypted ? chunkSize : BACKUP_CHUNK_SIZE)) {
        if (written + plain.length > entry.size) {
          throw new BackupFormatError("备份条目内容超出声明大小：" + entry.path, "corrupt");
        }
        const last = written + plain.length === entry.size;
        entryHash.update(plain);
        let output = plain;
        if (encrypted && key && cipher) {
          counter += 1;
          if (counter > counterLimit) throw new BackupFormatError("备份内容过大", "limit");
          output = encryptChunk(
            key,
            Buffer.from(cipher.noncePrefix, "base64"),
            counter,
            plain,
            chunkAad(headerHash, entryIndex, chunkIndex, counter, last),
          );
        }
        writeAll(output);
        written += plain.length;
        chunkIndex += 1;
      }
      if (written !== entry.size) {
        throw new BackupFormatError("备份条目大小与内容不一致：" + entry.path, "corrupt");
      }
      trailerEntries.push({ path: entry.path, size: entry.size, sha256: entryHash.digest("hex") });
    }
    const trailer: BackupTrailer = { entries: trailerEntries, warnings, summary };
    const trailerPlain = Buffer.from(JSON.stringify(trailer), "utf8");
    if (trailerPlain.length > MAX_TRAILER_BYTES) throw new BackupFormatError("备份尾部清单过大", "limit");
    let trailerOut: Buffer = trailerPlain;
    if (encrypted && key && cipher) {
      counter += 1;
      if (counter > counterLimit) throw new BackupFormatError("备份内容过大", "limit");
      trailerOut = encryptChunk(
        key,
        Buffer.from(cipher.noncePrefix, "base64"),
        counter,
        trailerPlain,
        trailerAad(headerHash, counter),
      );
    }
    writeAll(lengthPrefix(trailerOut.length));
    writeAll(trailerOut);
    fsyncSync(fd);
    finished = true;
    return { bytes: statSync(filePath).size, sha256: fileHash.digest("hex"), header, trailer };
  } catch (error) {
    if (error instanceof BackupFormatError) throw error;
    throw new BackupFormatError("写入备份文件失败：" + (error instanceof Error ? error.message : String(error)), "corrupt");
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
    if (!finished) { try { rmSync(filePath, { force: true }); } catch { /* best effort */ } }
  }
}

/**
 * 解密（如需要）并解包到 targetDir，逐条校验大小与 SHA-256，最后校验认证尾部。
 * 目标目录必须由调用方提供且与在线数据隔离（staging）；任何失败都应丢弃整个目标目录。
 */
export async function extractBackupArchive(options: {
  filePath: string;
  password?: string;
  targetDir: string;
}): Promise<VerifiedBackup> {
  const { filePath, password, targetDir } = options;
  const fd = openSync(filePath, "r");
  try {
    const { header, headerHash } = readHeaderFromFd(fd);
    const encrypted = header.encrypted;
    // 错误密码在这里失败：此时尚未创建任何恢复文件。
    const key = encrypted ? await unlockBackup(header, password) : Buffer.alloc(0);
    const cipher = header.cipher;
    const prefix = cipher ? Buffer.from(cipher.noncePrefix, "base64") : Buffer.alloc(0);
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    let counter = 0;
    const computed: BackupTrailerEntry[] = [];
    // 头部已消费完毕，文件位置正好在条目数据起点。
    for (let entryIndex = 0; entryIndex < header.entries.length; entryIndex += 1) {
      const entry = header.entries[entryIndex]!;
      const destination = path.join(targetDir, entry.path);
      mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
      const out = openSync(destination, "wx", 0o600);
      const entryHash = createHash("sha256");
      let remaining = entry.size;
      let chunkIndex = 0;
      let written = 0;
      try {
        while (remaining > 0) {
          const take = Math.min(cipher ? cipher.chunkSize : BACKUP_CHUNK_SIZE, remaining);
          const storedLength = take + (encrypted ? GCM_TAG_BYTES : 0);
          const stored = readExact(fd, storedLength);
          const last = remaining - take === 0;
          let plain: Buffer;
          if (encrypted) {
            counter += 1;
            plain = decryptChunk(key, prefix, counter, stored, chunkAad(headerHash, entryIndex, chunkIndex, counter, last));
          } else {
            plain = stored;
          }
          if (plain.length !== take) throw new BackupFormatError("备份条目数据长度不一致", "corrupt");
          entryHash.update(plain);
          let offset = 0;
          while (offset < plain.length) {
            const writtenNow = writeSync(out, plain, offset, plain.length - offset);
            if (writtenNow <= 0) throw new BackupFormatError("写入恢复暂存目录失败", "corrupt");
            offset += writtenNow;
          }
          written += take;
          remaining -= take;
          chunkIndex += 1;
        }
      } finally {
        closeSync(out);
      }
      if (written !== entry.size) throw new BackupFormatError("备份条目大小不一致", "corrupt");
      computed.push({ path: entry.path, size: entry.size, sha256: entryHash.digest("hex") });
    }
    const trailerLengthBytes = readExact(fd, 4);
    const trailerLength = trailerLengthBytes.readUInt32BE(0);
    const maxTrailerStored = MAX_TRAILER_BYTES + (encrypted ? GCM_TAG_BYTES : 0);
    if (trailerLength <= 0 || trailerLength > maxTrailerStored) throw new BackupFormatError("备份尾部清单无效", "corrupt");
    let trailerRaw = readExact(fd, trailerLength);
    if (encrypted) {
      counter += 1;
      trailerRaw = decryptChunk(key, prefix, counter, trailerRaw, trailerAad(headerHash, counter));
    }
    // 尾部之后不允许多余字节（截断或拼接都会被检测）。
    const extra = Buffer.alloc(1);
    let extraRead = 0;
    try { extraRead = readSync(fd, extra, 0, 1, null); } catch { extraRead = 0; }
    if (extraRead > 0) throw new BackupFormatError("备份文件包含多余数据", "corrupt");
    let parsedTrailer: unknown;
    try { parsedTrailer = JSON.parse(trailerRaw.toString("utf8")); } catch { throw new BackupFormatError("备份尾部清单不是有效 JSON", "corrupt"); }
    const trailer = validateTrailer(parsedTrailer, header, computed);
    return { header, trailer, entries: computed };
  } catch (error) {
    if (error instanceof BackupFormatError) throw error;
    throw new BackupFormatError("读取备份文件失败：" + (error instanceof Error ? error.message : String(error)), "corrupt");
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
  }
}

function validateTrailer(raw: unknown, header: BackupHeader, computed: BackupTrailerEntry[]): BackupTrailer {
  if (!isPlainObject(raw)) throw new BackupFormatError("备份尾部清单无效", "corrupt");
  if (!Array.isArray(raw.entries) || raw.entries.length !== header.entries.length) {
    throw new BackupFormatError("备份尾部条目数量不一致", "corrupt");
  }
  if (!Array.isArray(raw.warnings)) throw new BackupFormatError("备份尾部告警清单无效", "corrupt");
  if (!isPlainObject(raw.summary)) throw new BackupFormatError("备份尾部汇总信息无效", "corrupt");
  const warnings: string[] = [];
  for (const item of raw.warnings) {
    if (typeof item !== "string" || item.length > 2000) throw new BackupFormatError("备份尾部告警清单无效", "corrupt");
    warnings.push(item);
  }
  const entries: BackupTrailerEntry[] = [];
  for (let index = 0; index < header.entries.length; index += 1) {
    const expected = header.entries[index]!;
    const actual = raw.entries[index];
    const hash = computed[index]!;
    if (!isPlainObject(actual)) throw new BackupFormatError("备份尾部条目无效", "corrupt");
    if (actual.path !== expected.path || actual.size !== expected.size || actual.sha256 !== hash.sha256) {
      throw new BackupFormatError("备份内容校验失败（条目摘要不一致）", "corrupt");
    }
    if (typeof actual.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(actual.sha256)) {
      throw new BackupFormatError("备份条目摘要格式无效", "corrupt");
    }
    entries.push({ path: expected.path, size: expected.size, sha256: hash.sha256 });
  }
  const summaryRaw = raw.summary as Record<string, unknown>;
  const includes = validateIncludes(summaryRaw.includes);
  const countsRaw = summaryRaw.counts;
  if (!isPlainObject(countsRaw)) throw new BackupFormatError("备份尾部汇总信息无效", "corrupt");
  const counts: Partial<BackupCounts> = {};
  for (const key of ["conversations", "messages", "media", "diaries", "calendar", "peers", "moments", "photos", "stickers", "decoCustom"] as const) {
    const value = countsRaw[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new BackupFormatError("备份尾部统计信息无效", "corrupt");
    }
    counts[key] = Math.trunc(value);
  }
  return { entries, warnings, summary: { counts, includes } };
}
