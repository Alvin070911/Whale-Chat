import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { WebSocket, WebSocketServer } from "ws";
import { randomBytes, createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, lstatSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import path from "node:path";

import {
  AckFrame,
  Json,
  ConversationInfo,
  HelloFrame,
  MessagePayload,
  PairRequestFrame,
  SealedFrame,
  SecureChannel,
  WhaleIdentity,
  WhaleMessage,
  WireFrame,
  b64,
  deriveMediaToken,
  deriveSessionSecret,
  verifyClientHelloProof,
  wrapSessionSecret,
  frameFromJson,
  frameToJson,
  fromB64,
  messageToJson,
  pairingUri,
} from "@whale/protocol";

import { HostPaths, log } from "./paths.js";
import { MessageStore, MediaRecord, Peer, TranslationRow } from "./store.js";
import { BackupService, applyPendingRestore, currentAppVersion, type BackupLastRestore } from "./backup-service.js";
import {
  CALENDAR_TICK_MS,
  CalendarError,
  CalendarService,
  normalizeCalendarChatMode,
  normalizeCalendarMorningTime,
  pickCalendarChat,
  type CalendarChatTarget,
  type CalendarItem,
} from "./calendar.js";
import { handleSpace } from "./space-service.js";
import { handleDeco } from "./deco-service.js";
import { checkHello, checkPairRequest, createPairingSession, pairingUriOf, randomToken } from "./pairing-service.js";
import { applyAck, type ReceiptDeps } from "./receipts-service.js";
import { LinkPreviewer } from "./link-preview.js";
import { looksLikeMarkdown } from "./markdown.js";
import {
  TRANSLATION_MAX_CHARS,
  autoTranslationEnabled,
  languageDisplayName,
  normalizeConversationLanguage,
  translationTargetFor,
} from "./translation.js";
import {
  DEFAULT_DEEPSEEK_BASE_URL,
  DEFAULT_DEEPSEEK_MODEL,
  DeepSeekError,
  buildDeepSeekTranslationMessages,
  cleanDeepSeekTranslation,
  deepseekChat,
  deepseekKeyHint,
  deepseekTestConnection,
  normalizeDeepSeekBaseUrl,
  normalizeDeepSeekModel,
  validateDeepSeekBaseUrl,
} from "./translation-deepseek.js";
import {
  createHolidayCalendar,
  type CalendarDayInfo,
  type HolidayCalendar,
  type HolidayInfo,
} from "./calendar-days.js";
import { DeepSeekStatusService, type DeepSeekStatusView } from "./deepseek-status.js";
import {
  DecoCatalog,
  DecoSelection,
  DecorationDoc,
  DEFAULT_SELECTION,
  buildCustomCatalogEntry,
  buildDecorationDoc,
  loadCatalog,
  makeCustomId,
  normalizeSelection,
  resolveDecoDir,
} from "./deco-catalog.js";
import type { CustomDecoRow, DiaryMedia } from "./store.js";

/** 本地日期 YYYY-MM-DD（日记按天存）。 */
function localDate(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return now.getFullYear() + "-" + pad(now.getMonth() + 1) + "-" + pad(now.getDate());
}

const CONVERSATION_PERSONA_MAX = 20000;
const CONVERSATION_RELATIONSHIP_MAX = 12;

/** 本对话人格：保换行，trim，限长。 */
function cleanConversationPersona(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, CONVERSATION_PERSONA_MAX) : "";
}

/** 关系标签：单行、限长。 */
function cleanConversationRelationship(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, CONVERSATION_RELATIONSHIP_MAX);
}

/** 头像 mediaId：仅允许安全字符；不合法按“未设置”处理。 */
function cleanConversationAvatar(value: unknown): string {
  if (typeof value !== "string") return "";
  const id = value.trim();
  if (!id || id.length > 128 || !/^[A-Za-z0-9_.-]+$/.test(id)) return "";
  return id;
}

/** 从 REST body / WS payload 中提取会话新字段（未给的字段保持 undefined，供部分更新）。 */
export function conversationFieldsFrom(raw: Record<string, unknown>): ConversationExtra {
  const fields: ConversationExtra = {};
  if ("persona" in raw) fields.persona = typeof raw.persona === "string" ? raw.persona : "";
  if ("language" in raw) fields.language = typeof raw.language === "string" ? raw.language : "zh";
  if ("relationship" in raw) fields.relationship = typeof raw.relationship === "string" ? raw.relationship : "";
  if ("avatarMediaId" in raw) fields.avatarMediaId = typeof raw.avatarMediaId === "string" ? raw.avatarMediaId : "";
  if (typeof raw.autoTranslate === "boolean") fields.autoTranslate = raw.autoTranslate;
  return fields;
}
import { loadIdentity } from "./identity.js";
import { MediaHttpServer, detectMediaMime, matchesMediaToken, sanitizeMediaName } from "./media-server.js";
import { MediaStorage } from "./media-storage.js";
import { LocalApiServer } from "./api-server.js";
import { loadOrCreateHostTlsIdentity, type HostTlsIdentity } from "./tls-identity.js";

export type HostState = "stopped" | "starting" | "running" | "failed";

namespace HostServiceDefaultPorts {
  export const ws = 47800;
  export const media = 47801;
  export const api = 47802;
}

export interface PairingSession {
  token: string;
  expiresAt: number;
  hostAddress: string;
  port: number;
  publicKeyBase64: string;
  deviceName: string;
  tlsCertSha256Fingerprint: string;
}

export interface HostPrefs {
  deviceName?: string;
  closeToTray?: boolean;
  /** 翻译来源：dsh=插件桥接 DSH（默认）；deepseek=主机直连 DeepSeek API。 */
  translationProvider?: "dsh" | "deepseek";
  /** DeepSeek 接口地址 / 模型（密钥单独存放在 deepseekKeyPath，不在 prefs 里）。 */
  translationDeepseekBaseUrl?: string;
  translationDeepseekModel?: string;
  /** 只读下发：DeepSeek 配置的脱敏视图（绝不包含密钥）。 */
  translationDeepseek?: {
    hasKey?: boolean;
    keyHint?: string;
    baseUrl?: string;
    model?: string;
  };
  [key: string]: unknown;
}

export const SETTINGS_DEFAULT = {
  deviceName: "这台电脑",
  closeToTray: true,
  /** 装扮总开关（对应协议 enable_decoration）。 */
  decoEnabled: true,
  /** 动效强度：auto 跟随系统，full 全开，reduced 减弱。 */
  motion: "auto" as "auto" | "full" | "reduced",
  /** 日历 / 提醒：应用内提醒弹窗（窗口在托盘时也弹）。 */
  calendarPopup: true,
  /** 日历 / 提醒：Windows 系统通知（静音）。 */
  calendarWindowsNotify: true,
  /** 到点聊天提醒：ai=插件生成一句、fixed=固定文案、off=不发；早报不受它控制。 */
  calendarChatMode: "ai" as "ai" | "fixed" | "off",
  /** 每天早报开关。 */
  calendarMorningEnabled: true,
  /** 每天早报时间（HH:mm，本地时区）；默认 08:00，超过 12:00 不补发。 */
  calendarMorningTime: "08:00",
  /** 聊天里的网址自动变成链接卡片 / 直链文件自动下载（默认开）。 */
  linkCards: true,
  /** 节日/节气当天发祝福（独立于早报开关，默认开）。 */
  calendarFestivalGreetings: true,
  /** 翻译来源：默认继续用插件桥接 DSH；可切换为 DeepSeek API 密钥直连。 */
  translationProvider: "dsh" as "dsh" | "deepseek",
  translationDeepseekBaseUrl: DEFAULT_DEEPSEEK_BASE_URL,
  translationDeepseekModel: DEFAULT_DEEPSEEK_MODEL,
};

export function newMessageId(): string {
  return "m_" + Date.now().toString(36) + "_" + randomBytes(3).toString("hex");
}

export { randomToken } from "./pairing-service.js";

export function sha256Hex(input: Buffer | string): string {
  return createHash("sha256").update(input).digest("hex");
}

export function guessMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const table: Record<string, string> = {
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
    ".gif": "image/gif", ".webp": "image/webp", ".heic": "image/heic",
    ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown",
    ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm",
    ".m4a": "audio/mp4", ".wav": "audio/wav", ".mp3": "audio/mpeg",
    ".aac": "audio/aac", ".ogg": "audio/ogg", ".zip": "application/zip",
  };
  return table[ext] ?? "application/octet-stream";
}

/** 一次通话的临时状态（UI 侧也维护，这里只做信令中转）。 */
export interface HostEvents {
  event: { type: string; data?: unknown };
}

export interface HostServiceOptions {
  /** 测试用：替换链接抓取用的 fetch（外网 mock） */
  linkPreviewFetch?: typeof fetch;
  /** 测试用：允许抓本机/内网 fixture */
  linkPreviewAllowPrivate?: boolean;
  linkPreviewCardDeadlineMs?: number;
  linkPreviewResourceTimeoutMs?: number;
  linkPreviewCacheTtlMs?: number;
  linkPreviewLog?: (message: string) => void;
  /** 测试用：翻译任务超时（毫秒）；默认 30000。 */
  translationTimeoutMs?: number;
  /** 测试用：DeepSeek 翻译请求的 fetch 注入；默认用全局 fetch。 */
  deepseekFetch?: typeof fetch;
  /** 测试用：节假日数据 fetch 注入（null 禁用联网）；默认用模块默认（生产联网、vitest 不自动联网）。 */
  holidayFetch?: typeof fetch | null;
  holidayNow?: () => number;
  holidayAutoRefresh?: boolean;
  holidayUpdateIntervalMs?: number;
  /** 测试用：DeepSeek 官方服务状态（status.deepseek.com）fetch / 时钟 / 抖动注入。 */
  deepseekStatusFetch?: typeof fetch;
  deepseekStatusNow?: () => number;
  deepseekStatusRandom?: () => number;
  deepseekStatusTimeoutMs?: number;
  deepseekStatusPollMinMs?: number;
  deepseekStatusPollMaxMs?: number;
  deepseekStatusBaseUrl?: string;
  /** Test/config override for the shared media storage quota. */
  mediaMaxBytes?: number;
}

export interface ConversationExtra {
  persona?: string;
  language?: string;
  relationship?: string;
  avatarMediaId?: string;
  autoTranslate?: boolean;
}

/** 下发给客户端的译文记录。 */
export interface TranslationRecord {
  messageId: string;
  chatId: string;
  lang: string;
  text: string;
  sourceLang: string;
  createdAt: number;
}

export class TranslationError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 503 = 400) {
    super(message);
    this.name = "TranslationError";
  }
}

interface TranslationJob {
  jobId: string;
  messageId: string;
  chatId: string;
  targetLang: string;
  text: string;
  auto: boolean;
  provider: "dsh" | "deepseek";
  sourceLang: string;
  timer: ReturnType<typeof setTimeout>;
}

export class HostService extends EventEmitter {
  static readonly defaultWsPort = 47800;
  static readonly defaultMediaPort = 47801;
  static readonly defaultApiPort = 47802;

  /** 实际监听端口（配 0 时由系统分配，测试用）。 */
  wsPort = Number(process.env.WHALE_WS_PORT ?? HostServiceDefaultPorts.ws);
  mediaPort = Number(process.env.WHALE_MEDIA_PORT ?? HostServiceDefaultPorts.media);
  apiPort = Number(process.env.WHALE_API_PORT ?? HostServiceDefaultPorts.api);

  readonly paths: HostPaths;
  readonly store: MessageStore;
  /** 完整备份/恢复（单文件 .whalebackup）：见 backup-service.ts。 */
  readonly backup: BackupService;
  /** 本次启动是否应用了待处理恢复（供 /health 与设置页展示）。 */
  private lastRestore: BackupLastRestore | null = null;
  private readonly linkPreviewer: LinkPreviewer;
  private readonly translationTimeoutMs: number;
  private readonly deepseekFetch?: typeof fetch;
  private readonly translationJobs = new Map<string, TranslationJob>();
  /** DeepSeek 直连：密钥只在主机内存/独立文件；进行中的请求可取消。 */
  private deepseekApiKey = "";
  /** SHA-256-bound endpoint sidecar prevents a legacy prefs URL from redirecting a saved secret. */
  private deepseekKeyBaseUrl = "";
  private readonly deepseekAborts = new Map<string, AbortController>();
  private readonly deepseekQueue: string[] = [];
  private deepseekRunning = 0;
  identity: WhaleIdentity;

  state: HostState = "stopped";
  lastError: string | null = null;
  lanIp: string | null = null;

  /** DSH 插件是否在线（它连着 /plugin/events 就算在线）。 */
  pluginOnline = false;
  pluginName = "";
  private pluginClients = 0;

  peer: Peer | null = null;
  phoneOnline = false;
  peerTyping = false;
  unread = 0;
  unreadByChat: Record<string, number> = {};

  messages: WhaleMessage[] = [];
  conversations: ConversationInfo[] = [];
  activeChatId = "chat";

  prefs: HostPrefs = {};

  /** 是否有桌面 UI 连着 /events：决定 calendar-due 直接发还是先攒着等 UI 上线。 */
  uiOnline = false;
  /** 日历 / 任务 / 提醒：DB、重复展开、调度、早报、AI 兜底都在这里。 */
  readonly calendar: CalendarService;
  /** 节假日/节气数据：内置 + 自动更新（holiday-cn）；供日历展示与早报祝福。 */
  readonly holiday: HolidayCalendar;
  /** DeepSeek 官方服务状态（status.deepseek.com）：懒启动 + 后台轮询，不阻塞聊天。 */
  private readonly deepseekStatusService: DeepSeekStatusService;
  private calendarTimer: NodeJS.Timeout | null = null;
  private calendarLoopPromise: Promise<void> | null = null;

  /** 装扮目录（随安装包发布的静态资源清单）。 */
  catalog: DecoCatalog;
  decoDir: string;
  private customRows: CustomDecoRow[] = [];

  private pairing: PairingSession | null = null;
  private socket: WebSocket | null = null;
  /** 多设备：每条连接一个通道（密钥按各自公钥推导）。 */
  private connections = new Map<WebSocket, {
    peer: Peer;
    channel: SecureChannel;
    appVersion: string;
    deletionSyncRequired: boolean;
    deletionSnapshotId: string | null;
    deletionSnapshotAcked: boolean;
    fullSyncRequired: boolean;
    historySyncStarted: boolean;
    historySyncReady: boolean;
    historySyncCursor: number;
    historySyncTarget: number;
  }>();
  private channel: SecureChannel | null = null;
  private sessionSecret: Buffer | null = null;
  private maxSeq = 0;
  private frameQueue: Promise<void> = Promise.resolve();
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private stopRequested = false;
  private disposePromise: Promise<void> | null = null;
  private disposed = false;

  private wsServer: HttpsServer | null = null;
  private wss: WebSocketServer | null = null;
  private tlsIdentity: HostTlsIdentity | null = null;
  private mediaServer: MediaHttpServer | null = null;
  private readonly mediaStorage!: MediaStorage;
  private apiServer: LocalApiServer | null = null;

  constructor(paths: HostPaths, options: HostServiceOptions = {}) {
    super();
    this.paths = paths;
    // 启动最早阶段应用待处理的完整恢复：必须在打开数据库/媒体/身份之前完成。
    // 任何失败都会回滚并保留现有数据；这里返回 null 表示按原数据启动。
    this.lastRestore = applyPendingRestore(paths);
    this.store = MessageStore.open(paths.dbPath);
    try {
    this.backup = new BackupService({ paths, store: this.store, appVersion: currentAppVersion() });
    this.mediaStorage = new MediaStorage({ store: this.store, mediaDir: this.paths.mediaDir, mediaMaxBytes: options.mediaMaxBytes });
    this.loadApiToken();
    this.identity = loadIdentity(paths);
    this.decoDir = resolveDecoDir();
    this.catalog = loadCatalog(this.decoDir);
    this.loadCustomDeco();
    this.loadPrefs();
    this.linkPreviewer = new LinkPreviewer({
      saveMedia: (bytes, name, mime) => this.saveMedia(bytes, name, mime),
      fetchImpl: options.linkPreviewFetch,
      allowPrivate: options.linkPreviewAllowPrivate,
      cardDeadlineMs: options.linkPreviewCardDeadlineMs,
      resourceTimeoutMs: options.linkPreviewResourceTimeoutMs,
      cacheTtlMs: options.linkPreviewCacheTtlMs,
      log: options.linkPreviewLog ?? ((message) => log(this.paths, "链接卡片：" + message)),
    });
    const timeout = Number(options.translationTimeoutMs);
    this.translationTimeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : 30000;
    this.deepseekFetch = options.deepseekFetch;
    this.holiday = createHolidayCalendar({
      ...(options.holidayFetch !== undefined ? { fetch: options.holidayFetch } : {}),
      ...(options.holidayNow ? { now: options.holidayNow } : {}),
      ...(options.holidayAutoRefresh !== undefined ? { autoRefresh: options.holidayAutoRefresh } : {}),
      ...(options.holidayUpdateIntervalMs !== undefined ? { updateIntervalMs: options.holidayUpdateIntervalMs } : {}),
      dataDir: this.paths.root,
      log: (message) => log(this.paths, "日历数据：" + message),
    });
    this.deepseekStatusService = new DeepSeekStatusService({
      ...(options.deepseekStatusBaseUrl ? { baseUrl: options.deepseekStatusBaseUrl } : {}),
      ...(options.deepseekStatusFetch ? { fetchImpl: options.deepseekStatusFetch } : {}),
      ...(options.deepseekStatusNow ? { now: options.deepseekStatusNow } : {}),
      ...(options.deepseekStatusRandom ? { random: options.deepseekStatusRandom } : {}),
      ...(options.deepseekStatusTimeoutMs !== undefined ? { timeoutMs: options.deepseekStatusTimeoutMs } : {}),
      ...(options.deepseekStatusPollMinMs !== undefined ? { pollMinMs: options.deepseekStatusPollMinMs } : {}),
      ...(options.deepseekStatusPollMaxMs !== undefined ? { pollMaxMs: options.deepseekStatusPollMaxMs } : {}),
      onChange: (status) => this.broadcastDeepseekStatus(status),
      log: (message) => log(this.paths, "DeepSeek 状态：" + message),
    });
    this.runStartupChecks();
    this.calendar = new CalendarService({
      store: this.store,
      publish: (type, data) => this.publish(type, data),
      sendFromDsh: (text, chatId) => this.sendFromDsh(text, chatId),
      pluginOnline: () => this.pluginOnline,
      prefs: () => this.prefsJson(),
      uiOnline: () => this.uiOnline,
      resolveChat: () => this.resolveCalendarChat(),
      broadcastRefresh: () => this.send({ type: "calendar", op: "refresh", payload: {} }),
      log: (message) => log(this.paths, message),
      dayInfo: (from, to) => this.holiday.days(from, to),
      festivalNames: (date) => this.holiday.festivalNames(date),
    });
    } catch (error) {
      try { this.store.close(); } catch { /* preserve the initialization error */ }
      throw error;
    }
  }

  /** 数据库自检 + 定期备份：静默丢数据是最难被发现的故障，启动时先兜一层。 */
  private dbIntegrity = "unknown";
  private lastBackup: { file: string; bytes: number; at: number } | null = null;

  private runStartupChecks(): void {
    this.dbIntegrity = this.store.integrityCheck();
    if (this.dbIntegrity !== "ok") {
      log(this.paths, "数据库自检没通过：" + this.dbIntegrity);
    }
    const dir = path.join(this.paths.root, "backups");
    const backup = this.store.backupTo(dir);
    if (backup) {
      this.lastBackup = { ...backup, at: Date.now() };
      log(this.paths, "已备份数据库 " + path.basename(backup.file) + "（" + Math.round(backup.bytes / 1024) + " KB）");
    } else {
      const existing = this.store.listBackups(dir);
      if (existing[0]) this.lastBackup = { ...existing[0] };
    }
  }

  /** 给 /health 和控制面板看的数据健康状况 */
  dataHealth(): { integrity: string; lastBackupAt: number | null; lastBackupFile: string | null; backups: number } {
    const backups = this.store.listBackups(path.join(this.paths.root, "backups")).length;
    return {
      integrity: this.dbIntegrity,
      lastBackupAt: this.lastBackup?.at ?? null,
      lastBackupFile: this.lastBackup?.file ?? null,
      backups,
    };
  }

  // ---------------- 装扮 ----------------

  get decoEnabled(): boolean {
    return this.prefs.decoEnabled !== false;
  }

  /** ownerId：本机是 "pc"，手机是自己的 deviceId。 */
  decorationSelection(ownerId: string): DecoSelection {
    const raw = this.store.getDecoration(ownerId);
    if (!raw) return { ...DEFAULT_SELECTION, pendants: [] };
    try {
      return normalizeSelection(JSON.parse(raw));
    } catch {
      return { ...DEFAULT_SELECTION, pendants: [] };
    }
  }

  saveDecorationSelection(ownerId: string, input: unknown): DecoSelection {
    const next = normalizeSelection(input);
    this.store.setDecoration(ownerId, JSON.stringify(next));
    return next;
  }

  decorationDoc(ownerId: string): DecorationDoc {
    return buildDecorationDoc(this.catalog, this.decorationSelection(ownerId), ownerId, Date.now(), this.decoEnabled);
  }

  /**
   * viewer 视角：self 是这台设备，peer 是电脑（或反过来）。
   * byUser 是「每条消息按发送者自己的装扮渲染」用的映射，群聊/多设备时只有它是对的。
   */
  /** 把用户上传的装饰并进 catalog，两端从 /deco 就能看到。 */
  private loadCustomDeco(): void {
    this.customRows = this.store.listCustomDeco();
        for (const row of this.customRows) {
      const entry = buildCustomCatalogEntry(row, "bundled://media/" + row.mediaId);
      if (row.kind === "bubble") this.catalog.bubbles.push(entry as never);
      else if (row.kind === "frame") this.catalog.frames.push(entry as never);
      else if (row.kind === "pendant") this.catalog.pendants.push(entry as never);
      else this.catalog.backgrounds.push(entry as never);
    }
  }

  /** 本地 API 的令牌：写文件给插件和界面读，改状态的请求要带它。 */
  apiToken: string = "";

  private loadApiToken(): void {
    const file = path.join(this.paths.root, "api-token");
    try {
      const info = lstatSync(file);
      if (!info.isFile() || info.isSymbolicLink()) {
        throw new Error("本地 API 令牌必须是普通文件，拒绝跟随符号链接");
      }
      if (process.platform !== "win32") chmodSync(file, 0o600);
      const stored = readFileSync(file, "utf8").trim();
      if (!/^[a-f0-9]{48}$/i.test(stored)) {
        throw new Error("本地 API 令牌文件格式无效，拒绝使用不安全的凭据");
      }
      this.apiToken = stored;
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
    if (!this.apiToken) {
      const token = randomBytes(24).toString("hex");
      // wx prevents overwriting a file created by another Host process at the same time.
      writeFileSync(file, token, { encoding: "utf8", flag: "wx", mode: 0o600 });
      if (process.platform !== "win32") chmodSync(file, 0o600);
      this.apiToken = token;
    }
  }

  /** 校验请求头里的令牌；只对会改状态的请求要求。 */
  checkToken(headers: Record<string, string | string[] | undefined>): boolean {
    const raw = headers["x-whale-token"];
    // Reject duplicate header values instead of silently accepting the first.
    if (typeof raw !== "string" || !raw || !this.apiToken) return false;
    const supplied = Buffer.from(raw, "utf8");
    const expected = Buffer.from(this.apiToken, "utf8");
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }

  /**
   * Rotate the loopback API credential after suspected disclosure. The new
   * token is persisted by atomic replacement and returned only to the caller
   * that authenticated with the previous token; tokens are never logged.
   */
  rotateApiToken(): string {
    const file = path.join(this.paths.root, "api-token");
    const temporary = path.join(this.paths.root, ".api-token-" + randomBytes(12).toString("hex") + ".tmp");
    const token = randomBytes(24).toString("hex");
    try {
      writeFileSync(temporary, token, { encoding: "utf8", flag: "wx", mode: 0o600 });
      if (process.platform !== "win32") chmodSync(temporary, 0o600);
      renameSync(temporary, file);
      this.apiToken = token;
      return token;
    } catch (error) {
      try { unlinkSync(temporary); } catch { /* preserve the rotation error */ }
      throw error;
    }
  }

  /** 表情包：AI 按名字发。 */
  stickers(): { id: string; name: string; mediaId: string }[] {
    return this.store.listStickers();
  }

  addSticker(name: string, mediaId: string): { id: string; name: string; mediaId: string } {
    const row = {
      id: "stk_" + Math.random().toString(36).slice(2, 10),
      name: name.slice(0, 16),
      mediaId,
      createdAt: Date.now(),
    };
    this.store.addSticker(row);
    return { id: row.id, name: row.name, mediaId: row.mediaId };
  }

  removeSticker(id: string): boolean {
    const exists = this.store.listStickers().some((item) => item.id === id);
    if (exists) this.store.removeSticker(id);
    return exists;
  }

  /** 日记：两个人各写各的，桌面「日记」页读写，插件也能写。 */
  listDiaries(limit = 200) {
    return this.store.listDiaries(limit);
  }

  diariesOfDate(date: string) {
    return this.store.diariesOfDate(date);
  }

  addDiary(input: { date?: string; author?: string; text: string; media?: DiaryMedia[]; mood?: string }) {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(input.date ?? "") ? (input.date as string) : localDate();
    const author = input.author === "pc" ? "pc" : "dsh";
    // 心情只存一个短词（开心/平静/累…），太长或带换行就当没填
    const mood = String(input.mood ?? "").replace(/\s+/g, "").slice(0, 8);
    const diary = this.store.addDiary({
      id: "d_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6),
      date,
      author,
      mood,
      text: input.text,
      media: input.media ?? [],
      createdAt: Date.now(),
    });
    this.publish("diary");
    log(this.paths, "日记 +1 " + date + " by " + author + "（" + input.text.length + " 字/" + (input.media?.length ?? 0) + " 个附件）");
    return diary;
  }

  removeDiary(id: string): boolean {
    const ok = this.store.removeDiary(id);
    if (ok) this.publish("diary");
    return ok;
  }

  /**
   * 说说 / 点赞 / 评论有变化：通知桌面 UI（SSE "moments"，界面自己重新拉）和已配对手机（WS space/moments 带完整快照）。
   * DSH 插件自动发说说走 POST /moments，也会经过这里，所以桌面空间页和 Android 空间页开着时能直接刷新。
   */
  notifyMomentsChanged(): void {
    this.publish("moments");
    this.send({
      type: "space",
      op: "moments",
      payload: {
        moments: this.store.listMoments(60),
        photos: this.store.listPhotos(""),
        notes: this.store.listGuestbook(100),
        visits: this.store.listVisits(8),
      } as unknown as Json,
    });
  }

  // ---------------- 日历 / 任务 / 提醒 ----------------

  /** 调度器/启动/GET 时把重复系列补到 horizon（today + 730 天）。 */
  ensureCalendarHorizon(now = Date.now()): number {
    return this.calendar.ensureHorizon(now);
  }

  /** GET /calendar：区间条目 + 无日期任务 + 节日/节气元数据。 */
  calendarList(from?: unknown, to?: unknown): { items: CalendarItem[]; undated: CalendarItem[]; days: CalendarDayInfo[] } {
    return this.calendar.list(from, to);
  }

  /** WS calendar.state：区间条目 + 无日期任务 + 区间日记（只读展示）。 */
  calendarState(from?: unknown, to?: unknown): {
    from: string;
    to: string;
    items: CalendarItem[];
    undated: CalendarItem[];
    diaries: ReturnType<MessageStore["diariesBetween"]>;
    days: CalendarDayInfo[];
  } {
    return this.calendar.state(from, to);
  }

  /** 节假日数据状态（设置页）。 */
  holidayInfo(): HolidayInfo {
    return this.holiday.info();
  }

  /** 立即检查更新（设置页按钮）。 */
  async refreshHolidays(): Promise<HolidayInfo> {
    return this.holiday.refresh();
  }

  /** DeepSeek 官方服务状态：首次访问才开始后台轮询；立即返回缓存/未知态，不等网络。 */
  deepseekStatus(): DeepSeekStatusView {
    this.deepseekStatusService.start();
    return this.deepseekStatusService.getStatus();
  }

  /** 手动刷新：强制跳过 ETag 拉一次官方状态（最长受请求超时约束）。 */
  async refreshDeepseekStatus(): Promise<DeepSeekStatusView> {
    return this.deepseekStatusService.refresh({ force: true });
  }

  /** 状态变化：桌面走 SSE（/events 的 deepseek-status 事件），手机走 WS deepseek-status 帧。 */
  private broadcastDeepseekStatus(status: DeepSeekStatusView): void {
    this.publish("deepseek-status", status);
    this.send({ type: "deepseek-status", status: status as unknown as Json });
  }

  createCalendarItem(raw: Record<string, unknown>): { item: CalendarItem; created: number } {
    return this.calendar.create(raw);
  }

  updateCalendarItem(raw: Record<string, unknown>): { item: CalendarItem; updated: number } {
    return this.calendar.update(raw);
  }

  completeCalendarItem(id: unknown, done?: unknown): CalendarItem {
    return this.calendar.complete(id, done);
  }

  snoozeCalendarItem(id: unknown, minutes: unknown): CalendarItem {
    return this.calendar.snooze(id, minutes);
  }

  deleteCalendarItem(id: unknown, scope?: unknown): { removed: number } {
    return this.calendar.remove(id, scope);
  }

  claimCalendarBatch(batchId: unknown): boolean {
    return this.calendar.claim(batchId);
  }

  /** 日历区间日记（GET /diaries?from=&to= 用）。 */
  listDiariesBetween(from: string, to: string) {
    return this.store.diariesBetween(from, to);
  }

  /** 到点检查（测试可传固定 now）；调度器每 5 秒调一次。 */
  async calendarTick(now = Date.now()): Promise<void> {
    await this.calendar.tick(now);
  }

  /** 早报检查（测试可传固定 now）；调度器每个 tick 后调。 */
  async calendarMorningCheck(now = Date.now()): Promise<void> {
    await this.calendar.morningCheck(now);
  }

  /** 到点/早报发到哪个会话：优先 ai:default，其次第一个 AI 会话，否则主聊天（非 AI）。 */
  resolveCalendarChat(): CalendarChatTarget {
    const conversations = this.conversations.length > 0 ? this.conversations : this.store.conversations();
    return pickCalendarChat(conversations);
  }

  /**
   * UI 的 /events 连上/断开时由 api-server 调：
   * true 时先刷出离线期间攒下的 calendar-due 批次，再立刻跑一次到点检查。
   */
  setUiOnline(online: boolean): void {
    this.uiOnline = online;
    if (!online) return;
    this.calendar.flushPendingUiBatches();
    void this.calendarTick().catch((error) => log(this.paths, "日历调度异常: " + String(error)));
  }

  private startCalendarScheduler(): void {
    if (this.calendarTimer) return;
    this.calendarTimer = setInterval(() => {
      void this.runCalendarLoop();
    }, CALENDAR_TICK_MS);
    this.calendarTimer.unref?.();
  }

  private async stopCalendarScheduler(): Promise<void> {
    if (this.calendarTimer) clearInterval(this.calendarTimer);
    this.calendarTimer = null;
    // Do not let an already-running tick outlive stop()/dispose() and access
    // the SQLite store after it has been closed.
    const running = this.calendarLoopPromise;
    if (running) await running;
  }

  /** 每个 tick 跑：到点/错过 → 早报检查；同一时间只允许一个循环。 */
  private runCalendarLoop(): Promise<void> {
    if (this.calendarLoopPromise) return this.calendarLoopPromise;
    const pending = (async () => {
      try {
        await this.calendarTick();
        await this.calendarMorningCheck();
      } catch (error) {
        log(this.paths, "日历调度异常: " + String(error));
      }
    })();
    this.calendarLoopPromise = pending;
    void pending.then(
      () => { if (this.calendarLoopPromise === pending) this.calendarLoopPromise = null; },
      () => { if (this.calendarLoopPromise === pending) this.calendarLoopPromise = null; },
    );
    return pending;
  }

  // ---------------- 声音插件的音色列表 ----------------
  /** 解析上报的音色列表：只认 rvc / gpt 两种引擎，字段不全的条目丢掉 */
  private parseVoiceOptions(raw: string): {
    voices: { id: string; engine: "rvc" | "gpt"; name: string; available: boolean }[];
    defaults: { rvc: string | null; gpt: string | null };
    updatedAt: number;
  } {
    try {
      const parsed = JSON.parse(raw) as { voices?: unknown; defaults?: unknown; updatedAt?: number };
      const voices: { id: string; engine: "rvc" | "gpt"; name: string; available: boolean }[] = [];
      const seen = new Set<string>();
      if (Array.isArray(parsed.voices)) {
        for (const item of parsed.voices) {
          if (!item || typeof item !== "object") continue;
          const record = item as Record<string, unknown>;
          const id = typeof record.id === "string" ? record.id.trim() : "";
          const engine = record.engine === "gpt" ? "gpt" : record.engine === "rvc" ? "rvc" : "";
          if (!id || !engine) continue;
          const key = engine + ":" + id;
          if (seen.has(key)) continue;
          seen.add(key);
          voices.push({
            id,
            engine,
            name: typeof record.name === "string" && record.name.trim() ? record.name.trim() : id,
            available: record.available !== false,
          });
        }
      }
      const defaults = (parsed.defaults ?? {}) as Record<string, unknown>;
      return {
        voices,
        defaults: {
          rvc: typeof defaults.rvc === "string" ? defaults.rvc : null,
          gpt: typeof defaults.gpt === "string" ? defaults.gpt : null,
        },
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      };
    } catch {
      return { voices: [], defaults: { rvc: null, gpt: null }, updatedAt: 0 };
    }
  }

  /** 桌面端「本对话设置」的音色下拉：只列本机声音插件真实有的音色（音色模型不会上传） */
  voiceOptions() {
    const raw = this.store.getMeta("voice_options");
    return raw ? this.parseVoiceOptions(raw) : { voices: [], defaults: { rvc: null, gpt: null }, updatedAt: 0 };
  }

  /** 声音插件（dsh-voice-studio）读到的音色列表上报到这里；桌面端下拉框跟着更新 */
  setVoiceOptions(input: { voices?: unknown; defaults?: unknown }): void {
    const payload = this.parseVoiceOptions(JSON.stringify({ voices: input.voices, defaults: input.defaults }));
    const stored = { ...payload, updatedAt: Date.now() };
    this.store.setMeta("voice_options", JSON.stringify(stored));
    this.publish("voice-options", stored);
    log(this.paths, "音色列表已更新：" + payload.voices.map((item) => item.engine + "/" + item.id).join(", "));
  }

  /** 行为层旋钮：设置页里的滑块存这儿，插件通过 GET /behavior 读。 */
  behaviorPrefs(): Record<string, number> {
    const ai = (this.prefs.ai ?? {}) as Record<string, unknown>;
    const raw = (ai.behavior ?? {}) as Record<string, number>;
    const defaults: Record<string, number> = {
      ignoreRate: 0.05,
      observeMinMs: 8000,
      observeMaxMs: 25000,
      typoRate: 0.03,
      recallRate: 0.02,
      proactiveMaxPerDay: 2,
      proactiveMinGapMs: 3600000,
      proactiveIdleMs: 2700000,
      momentsAutoMaxPerDay: 1,
      momentsAutoMinGapMs: 4 * 60 * 60 * 1000,
      momentsAutoQuietStart: 23,
      momentsAutoQuietEnd: 7,
      maxBubbles: 3,
      maxChars: 30,
      gapMinMs: 1200,
      gapMaxMs: 3000,
    };
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === "number" && Number.isFinite(value)) defaults[key] = value;
    }
    return defaults;
  }

  saveBehaviorPrefs(patch: Record<string, number>): Record<string, number> {
    const ai = { ...((this.prefs.ai ?? {}) as Record<string, unknown>) };
    const current = { ...this.behaviorPrefs() };
    for (const [key, value] of Object.entries(patch)) {
      if (typeof value === "number" && Number.isFinite(value)) {
        current[key] = Math.max(0, Math.min(86400000, value));
      }
    }
    ai.behavior = current;
    this.savePrefs({ ai } as never);
    return current;
  }

  /** AI 的人格（系统提示）。空字符串表示用插件自带的那份。 */
  personaMarkdown(): string {
    const ai = (this.prefs.ai ?? {}) as Record<string, unknown>;
    return typeof ai.persona === "string" ? ai.persona : "";
  }

  savePersona(markdown: string): void {
    const ai = { ...((this.prefs.ai ?? {}) as Record<string, unknown>) };
    // 限个长度，避免有人把整本书贴进来
    ai.persona = markdown.slice(0, 20000);
    this.savePrefs({ ai } as never);
    log(this.paths, "人格已更新，长度 " + String(ai.persona).length);
  }

  /** 导入导出的 JSON：按会话合并，跳过已存在的消息 id。 */
  importChats(payload: { conversations?: { id?: string; title?: string; kind?: string; messages?: unknown[] }[] }): {
    conversations: number;
    messages: number;
    skipped: number;
  } {
    let conversations = 0;
    let messages = 0;
    let skipped = 0;
    for (const chat of payload.conversations ?? []) {
      const id = typeof chat.id === "string" ? chat.id : "";
      if (!id) continue;
      const existing = this.store.conversations().find((item) => item.id === id);
      if (!existing) {
        // 群聊没有了：老导出文件里的群聊按普通聊天导入，免得导入完打不开
        this.store.saveConversation({
          id,
          title: chat.title || "导入的会话",
          kind: chat.kind === "ai" ? "ai" : "chat",
          role: "",
          updatedAt: Date.now(),
        });
        conversations += 1;
      }
      for (const raw of chat.messages ?? []) {
        const message = raw as { id?: string; sender?: string; ts?: number; payload?: unknown; type?: string };
        if (!message?.id || !message.ts) {
          skipped += 1;
          continue;
        }
        if (this.store.messageExists(message.id)) {
          skipped += 1;
          continue;
        }
        this.store.insertImported({
          id: message.id,
          chatId: id,
          sender: message.sender || "pc",
          ts: Number(message.ts),
          type: message.type || "text",
          payload: (message.payload ?? {}) as Record<string, unknown>,
        });
        messages += 1;
      }
    }
    log(this.paths, "导入完成：会话 +" + conversations + " 消息 +" + messages + " 跳过 " + skipped);
    return { conversations, messages, skipped };
  }

  /** 导出聊天记录：json 给机器，html 给人看。 */
  exportChats(chatId: string | null, format: "json" | "html"): unknown {
    const conversations = this.store.conversations();
    const picked = chatId ? conversations.filter((item) => item.id === chatId) : conversations;
    const payload = picked.map((conversation) => ({
      id: conversation.id,
      title: conversation.title,
      kind: conversation.kind,
      // 导出给桌面端渲染完整聊天记录：保留 messageToJson 的全部字段（seq/replyTo/status/payload.segments 等），
      // 同时继续带 text 兼容旧导入/备份读取方。
      messages: this.store.messagesOf(conversation.id, 100000).map((message) => {
        const json = messageToJson(message) as Record<string, unknown>;
        return {
          ...json,
          id: message.id,
          sender: message.sender,
          type: message.payload.type,
          ts: message.ts,
          payload: message.payload,
          text:
            typeof (message.payload as { text?: string })?.text === "string"
              ? (message.payload as { text?: string }).text
              : "",
        };
      }),
    }));
    if (format === "json") return { version: 1, exportedAt: Date.now(), conversations: payload };
    const escape = (value: string) =>
      value.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);
    const body = payload
      .map(
        (conversation) =>
          "<h2>" +
          escape(conversation.title) +
          "</h2>" +
          conversation.messages
            .map((message) => {
              const time = new Date(message.ts).toLocaleString("zh-CN");
              const text = message.text || "[" + message.type + "]";
              return (
                '<div class="m ' + message.sender + '"><div class="meta">' +
                escape(time) + " · " + escape(message.sender) +
                '</div><div class="t">' + escape(text) + "</div></div>"
              );
            })
            .join(""),
      )
      .join("");
    return (
      "<!doctype html><meta charset=utf-8><title>鲸聊聊天记录</title>" +
      "<style>body{font:15px/1.7 system-ui;background:#f6f8fb;margin:0;padding:24px;color:#1b2430}" +
      "h2{font-size:16px;margin:28px 0 10px}.m{background:#fff;border-radius:10px;padding:10px 14px;margin:8px 0;max-width:70%}" +
      ".m.pc{margin-left:auto;background:#dbeafe}.m.mobile{background:#d1fae5}.m.dsh{background:#ede9fe}" +
      ".meta{font-size:12px;color:#64748b;margin-bottom:2px}.t{white-space:pre-wrap}</style>" + body
    );
  }

  /** 存储占用：媒体表、真实文件、数据库。 */
  storageStats(): {
    mediaCount: number;
    mediaBytes: number;
    dirBytes: number;
    dbBytes: number;
    orphanCount: number;
    orphanBytes: number;
  } {
    const rows = this.store.listMediaIds();
    const referenced = this.store.referencedMediaIds();
    let mediaBytes = 0;
    let orphanCount = 0;
    let orphanBytes = 0;
    for (const row of rows) {
      mediaBytes += row.size;
      if (!referenced.has(row.id)) {
        orphanCount++;
        orphanBytes += row.size;
      }
    }
    let dirBytes = 0;
    try {
      for (const file of readdirSync(this.paths.mediaDir)) {
        const stat = statSync(path.join(this.paths.mediaDir, file));
        if (stat.isFile()) dirBytes += stat.size;
      }
    } catch {
      dirBytes = mediaBytes;
    }
    // SQLite WAL mode keeps recent writes in sidecar files until checkpoint.
    // Count the full on-disk database footprint instead of only the main .db file.
    let dbBytes = 0;
    for (const file of [this.paths.dbPath, this.paths.dbPath + "-wal", this.paths.dbPath + "-shm"]) {
      try {
        dbBytes += statSync(file).size;
      } catch {
        // A sidecar may not exist when SQLite has checkpointed or closed it.
      }
    }
    return { mediaCount: rows.length, mediaBytes, dirBytes, dbBytes, orphanCount, orphanBytes };
  }

  /** 清掉没有任何消息/头像/装饰引用的媒体（文件 + 记录）。 */
  cleanOrphans(): { removed: number; freedBytes: number } {
    const referenced = this.store.referencedMediaIds();
    const rows = this.store.listMediaIds().filter((row) => !referenced.has(row.id));
    let freedBytes = 0;
    const drop: string[] = [];
    for (const row of rows) {
      const file = path.join(this.paths.mediaDir, row.id);
      try {
        if (existsSync(file)) {
          freedBytes += statSync(file).size;
          unlinkSync(file);
        }
      } catch {
        // 删不掉就留着记录，下次再说
        continue;
      }
      drop.push(row.id);
    }
    if (drop.length) this.store.deleteMediaRows(drop);
    log(this.paths, "清理孤儿媒体 " + drop.length + " 个，释放 " + (freedBytes / 1048576).toFixed(1) + " MB");
    return { removed: drop.length, freedBytes };
  }

  /** 上传的媒体是否真的存在（用于校验自定义装饰）。 */
  hasMedia(mediaId: string): boolean {
    try {
      return this.mediaServer?.has(mediaId) ?? false;
    } catch {
      return false;
    }
  }

  listCustom(): CustomDecoRow[] {
    return this.customRows;
  }

  addCustom(input: {
    kind: "bubble" | "frame" | "background" | "pendant";
    name: string;
    mediaId: string;
    meta?: Record<string, unknown>;
  }): CustomDecoRow {
    const row: CustomDecoRow = {
      id: makeCustomId(input.kind),
      kind: input.kind,
      name: input.name,
      mediaId: input.mediaId,
      meta: input.meta ?? {},
      createdAt: Date.now(),
    };
    this.store.addCustomDeco(row);
    this.customRows.push(row);
    const entry = buildCustomCatalogEntry(row, "bundled://media/" + row.mediaId);
    if (row.kind === "bubble") this.catalog.bubbles.push(entry as never);
    else if (row.kind === "frame") this.catalog.frames.push(entry as never);
    else if (row.kind === "pendant") this.catalog.pendants.push(entry as never);
    else this.catalog.backgrounds.push(entry as never);
    return row;
  }

  removeCustom(id: string): boolean {
    const row = this.store.removeCustomDeco(id);
    if (!row) return false;
    this.customRows = this.customRows.filter((item) => item.id !== id);
    const drop = (list: { id: string }[]) => {
      const index = list.findIndex((item) => item.id === id);
      if (index >= 0) list.splice(index, 1);
    };
    if (row.kind === "bubble") drop(this.catalog.bubbles as never);
    else if (row.kind === "frame") drop(this.catalog.frames as never);
    else if (row.kind === "pendant") drop(this.catalog.pendants as never);
    else drop(this.catalog.backgrounds as never);
    return true;
  }

  decoStateFor(viewerId: string): {
    self: DecorationDoc;
    peer: DecorationDoc;
    byUser: Record<string, DecorationDoc>;
    avatars: Record<string, string>;
  } {
    const otherId = viewerId === "pc" ? (this.peer?.deviceId ?? "mobile") : "pc";
    return {
      self: this.decorationDoc(viewerId),
      peer: this.decorationDoc(otherId),
      byUser: this.decorationByUser(),
      avatars: this.avatars(),
    };
  }

  /** 自定义头像：owner → mediaId。没设置就不返回。 */
  avatars(): Record<string, string> {
    return this.store.listAvatars();
  }

  setAvatar(ownerId: string, mediaId: string): void {
    if (!mediaId) {
      this.store.clearAvatar(ownerId);
    } else {
      this.store.setAvatar(ownerId, mediaId);
    }
    this.pushDecoState();
    this.publish("deco");
    log(this.paths, "头像已更新 owner=" + ownerId + " media=" + (mediaId || "-"));
  }

  /** 所有会说话的实体 → 各自的装扮文档（没有选择也给一份空文档）。 */
  decorationByUser(): Record<string, DecorationDoc> {
    // dsh 是 AI，也给它一份装扮（可以在设置里单独配）
    const map: Record<string, DecorationDoc> = { pc: this.decorationDoc("pc"), dsh: this.decorationDoc("dsh") };
    for (const peer of this.store.listPeers()) {
      map[peer.deviceId] = this.decorationDoc(peer.deviceId);
    }
    // 老消息没有 senderId 时按 "mobile" 兜底，映射到当前手机
    if (this.peer) map.mobile = map[this.peer.deviceId] ?? this.decorationDoc("mobile");
    return map;
  }

  /** 给每条连接推各自的 self/peer 文档。 */
  pushDecoState(): void {
    this.publish("deco");
    for (const [socket, entry] of this.connections) {
      const state = this.decoStateFor(entry.peer.deviceId);
      const frame: WireFrame = {
        type: "deco", op: "state", payload: state as unknown as Json,
      };
      try {
        const sealed: SealedFrame = entry.channel.seal(frameToJson(frame));
        socket.send(JSON.stringify(sealed));
      } catch (error) {
        log(this.paths, "推装扮失败: " + String(error));
      }
    }
  }

  get running(): boolean {
    return this.state === "running";
  }

  get cursor(): number {
    return this.maxSeq;
  }

  get publicKeyBase64(): string {
    return b64(this.identity.publicKeyBytes);
  }

  /** Public certificate fingerprint included in each pairing QR code. */
  get tlsCertSha256Fingerprint(): string | null {
    return this.tlsIdentity?.fingerprint ?? null;
  }

  private requireTlsIdentity(): HostTlsIdentity {
    if (!this.tlsIdentity) throw new Error("Host TLS identity has not been initialized");
    return this.tlsIdentity;
  }

  get deviceName(): string {
    return this.prefs.deviceName && this.prefs.deviceName.trim()
      ? this.prefs.deviceName.trim()
      : SETTINGS_DEFAULT.deviceName;
  }

  /** 当前会话的媒体 token（最后一次握手的那台设备）。 */
  get mediaToken(): string | null {
    return this.sessionSecret ? deriveMediaToken(this.sessionSecret).toString("base64") : null;
  }

  /**
   * 所有已配对设备的媒体 token。
   * 多设备时不能只认最后一次握手——否则配完新设备，老手机的图片/语音就 401。
   */
  private mediaTokens = new Set<string>();

  refreshMediaTokens(): void {
    const next = new Set<string>();
    for (const peer of this.store.listPeers()) {
      try {
        const secret = deriveSessionSecret(this.identity, fromB64(peer.publicKeyBase64));
        next.add(deriveMediaToken(secret).toString("base64"));
      } catch {
        // 单个设备密钥坏了不影响其他设备
      }
    }
    this.mediaTokens = next;
  }

  /** 配对二维码内容。 */
  get pairingCode(): string | null {
    return this.pairing ? pairingUriOf(this.pairing) : null;
  }

  // ---------------- 初始化 ----------------

  init(): void {
    this.peer = this.store.getPeer();
    this.seedConversations();
    // 群聊功能已移除：老库里的群会话连消息一起清掉，只剩「电脑 ↔ 手机」和 AI 会话
    const purgedGroups = this.store.purgeGroupConversations();
    if (purgedGroups.length) log(this.paths, "已移除旧群聊：" + purgedGroups.join(", "));
    this.conversations = this.store.conversations();
    this.messages = this.store.recent(500);
    this.maxSeq = this.store.maxSeq();
    if (this.peer) this.deriveSession();
  }

  private loadPrefs(): void {
    const defaults: HostPrefs = { ...SETTINGS_DEFAULT };
    try {
      if (existsSync(this.paths.settingsPath)) {
        const raw = JSON.parse(readFileSync(this.paths.settingsPath, "utf8"));
        if (raw && typeof raw === "object") Object.assign(defaults, raw);
      }
    } catch {
      // 配置坏了就用默认值
    }
    this.prefs = defaults;
    this.normalizePrefs();
    this.loadDeepSeekKey();
  }

  private deepseekKeyBindingPath(): string {
    return this.paths.deepseekKeyPath + ".binding";
  }

  private deepseekBindingValue(key: string, baseUrl: string): string {
    return createHash("sha256").update(key, "utf8").digest("hex") + "\n" + normalizeDeepSeekBaseUrl(baseUrl) + "\n";
  }

  private deepseekKeyIsBoundTo(baseUrl: string): boolean {
    return Boolean(
      this.deepseekApiKey && this.deepseekKeyBaseUrl &&
      this.deepseekKeyBaseUrl === normalizeDeepSeekBaseUrl(baseUrl),
    );
  }

  private loadDeepSeekKey(): void {
    try {
      this.deepseekApiKey = existsSync(this.paths.deepseekKeyPath)
        ? readFileSync(this.paths.deepseekKeyPath, "utf8").trim()
        : "";
      this.deepseekKeyBaseUrl = "";
      if (!this.deepseekApiKey) return;
      const bindingPath = this.deepseekKeyBindingPath();
      const configuredBase = normalizeDeepSeekBaseUrl(this.prefs.translationDeepseekBaseUrl);
      if (!existsSync(bindingPath)) {
        // Legacy keys can be safely migrated only when the old configuration still
        // points at the official default. Custom historical endpoints require re-entry.
        if (configuredBase !== DEFAULT_DEEPSEEK_BASE_URL) {
          log(this.paths, "DeepSeek 旧密钥缺少接口绑定记录；为防止历史 prefs 重定向，要求重新输入 API 密钥");
          return;
        }
        writeFileSync(bindingPath, this.deepseekBindingValue(this.deepseekApiKey, configuredBase), {
          encoding: "utf8", mode: 0o600,
        });
        this.deepseekKeyBaseUrl = configuredBase;
        return;
      }
      const [expectedHash = "", boundBase = ""] = readFileSync(bindingPath, "utf8").trimEnd().split("\n");
      const actualHash = createHash("sha256").update(this.deepseekApiKey, "utf8").digest("hex");
      const validHash = /^[a-f0-9]{64}$/.test(expectedHash) &&
        timingSafeEqual(Buffer.from(expectedHash, "hex"), Buffer.from(actualHash, "hex"));
      const invalidBase = validateDeepSeekBaseUrl(boundBase);
      if (!validHash || invalidBase || !boundBase) {
        log(this.paths, "DeepSeek 密钥与接口绑定记录无效；为保护密钥，要求重新输入 API 密钥");
        return;
      }
      this.deepseekKeyBaseUrl = normalizeDeepSeekBaseUrl(boundBase);
    } catch (error) {
      this.deepseekApiKey = "";
      this.deepseekKeyBaseUrl = "";
      log(this.paths, "读取 DeepSeek 翻译密钥或接口绑定记录失败：" + String(error));
    }
  }

  /** 设置自愈：日历字段 + 翻译来源 / DeepSeek 地址与模型；密钥不放在 prefs 里。 */
  private normalizePrefs(): void {
    this.prefs.calendarMorningTime = normalizeCalendarMorningTime(this.prefs.calendarMorningTime);
    this.prefs.calendarChatMode = normalizeCalendarChatMode(this.prefs.calendarChatMode);
    if (typeof this.prefs.calendarMorningEnabled !== "boolean") this.prefs.calendarMorningEnabled = true;
    if (typeof this.prefs.calendarPopup !== "boolean") this.prefs.calendarPopup = true;
    if (typeof this.prefs.calendarWindowsNotify !== "boolean") this.prefs.calendarWindowsNotify = true;
    if (typeof this.prefs.linkCards !== "boolean") this.prefs.linkCards = true;
    if (typeof this.prefs.calendarFestivalGreetings !== "boolean") this.prefs.calendarFestivalGreetings = true;
    this.prefs.translationProvider = this.prefs.translationProvider === "deepseek" ? "deepseek" : "dsh";
    this.prefs.translationDeepseekBaseUrl = normalizeDeepSeekBaseUrl(this.prefs.translationDeepseekBaseUrl);
    this.prefs.translationDeepseekModel = normalizeDeepSeekModel(this.prefs.translationDeepseekModel);
    // translationDeepseek 只是下发给界面的脱敏视图；密钥永远不进 settings.json
    const raw = this.prefs as Record<string, unknown>;
    delete raw.translationDeepseek;
    delete raw.translationDeepseekApiKey;
  }

  private saveDeepSeekKey(raw: string, baseUrl = this.prefs.translationDeepseekBaseUrl): void {
    const key = raw.trim();
    const bindingPath = this.deepseekKeyBindingPath();
    if (!key) {
      // Revoke in-memory use immediately, even if removing a file fails.
      this.deepseekApiKey = "";
      this.deepseekKeyBaseUrl = "";
      try {
        for (const file of [this.paths.deepseekKeyPath, bindingPath]) {
          if (existsSync(file)) unlinkSync(file);
        }
      } catch (error) {
        log(this.paths, "清除 DeepSeek 翻译密钥失败：" + String(error));
        throw new TranslationError("清除 DeepSeek API 密钥失败，请检查数据目录权限");
      }
      this.deepseekApiKey = "";
      this.deepseekKeyBaseUrl = "";
      log(this.paths, "DeepSeek 翻译密钥已清除");
      return;
    }
    if (key.length > 512) throw new TranslationError("DeepSeek API 密钥太长");
    const normalizedBase = normalizeDeepSeekBaseUrl(baseUrl);
    const invalidBase = validateDeepSeekBaseUrl(normalizedBase);
    if (invalidBase) throw new TranslationError(invalidBase, 400);
    try {
      // The sidecar includes the key digest. A partial update/crash therefore fails
      // closed instead of pairing an old endpoint with a newly written secret.
      writeFileSync(this.paths.deepseekKeyPath, key, { encoding: "utf8", mode: 0o600 });
      writeFileSync(bindingPath, this.deepseekBindingValue(key, normalizedBase), { encoding: "utf8", mode: 0o600 });
    } catch (error) {
      this.deepseekKeyBaseUrl = "";
      log(this.paths, "保存 DeepSeek 翻译密钥或接口绑定失败：" + String(error));
      throw new TranslationError("保存 DeepSeek API 密钥失败，请检查数据目录权限");
    }
    this.deepseekApiKey = key;
    this.deepseekKeyBaseUrl = normalizedBase;
    log(this.paths, "DeepSeek 翻译密钥已更新并绑定到当前接口地址");
  }

  async savePrefs(patch: HostPrefs): Promise<HostPrefs> {
    const incoming: Record<string, unknown> = { ...(patch as Record<string, unknown>) };
    const deepseekPatch = incoming.translationDeepseek;
    delete incoming.translationDeepseek;
    delete incoming.translationDeepseekApiKey;
    const ds = deepseekPatch && typeof deepseekPatch === "object"
      ? deepseekPatch as Record<string, unknown>
      : null;
    const apiKey = typeof ds?.apiKey === "string" ? ds.apiKey.trim() : "";
    const clearKey = ds?.clearKey === true;
    const requestedBaseUrl = typeof ds?.baseUrl === "string"
      ? ds.baseUrl
      : typeof incoming.translationDeepseekBaseUrl === "string"
        ? incoming.translationDeepseekBaseUrl
        : null;
    const currentBaseUrl = normalizeDeepSeekBaseUrl(this.prefs.translationDeepseekBaseUrl);
    if (requestedBaseUrl !== null) {
      const invalidBase = validateDeepSeekBaseUrl(requestedBaseUrl);
      if (invalidBase) throw new TranslationError(invalidBase, 400);
    }
    const nextBaseUrl = requestedBaseUrl === null
      ? currentBaseUrl
      : normalizeDeepSeekBaseUrl(requestedBaseUrl);
    // A saved key is bound to the endpoint selected when that key was entered.
    // Changing the endpoint without replacing/clearing the key would forward the
    // host's existing secret to a new destination on the next translation request.
    if (this.deepseekApiKey && nextBaseUrl !== currentBaseUrl && !apiKey && !clearKey) {
      throw new TranslationError("更换 DeepSeek 接口地址必须重新输入 API 密钥", 400);
    }
    if (apiKey) this.saveDeepSeekKey(apiKey, nextBaseUrl);
    else if (clearKey) this.saveDeepSeekKey("");
    if (typeof ds?.baseUrl === "string") incoming.translationDeepseekBaseUrl = ds.baseUrl;
    if (typeof ds?.model === "string") incoming.translationDeepseekModel = ds.model;
    this.prefs = { ...this.prefs, ...(incoming as HostPrefs) };
    this.normalizePrefs();
    try {
      writeFileSync(this.paths.settingsPath, JSON.stringify(this.prefs, null, 2), "utf8");
    } catch (error) {
      log(this.paths, "设置保存失败: " + String(error));
    }
    this.publish("status");
    // 桌面 UI 若开着设置页 / 改的是翻译来源，也立刻同步（不含密钥）
    this.publish("prefs", { prefs: this.prefsJson() });
    // 设置变了就推给已连接的手机，开了「跟随电脑端」的那端会立刻应用
    try {
      this.send({ type: "space", op: "prefs.state", payload: { prefs: this.prefsJson() } });
    } catch {
      // 没连手机就算了
    }
    return this.prefsJson();
  }

  prefsJson(): HostPrefs {
    this.normalizePrefs();
    const rest: Record<string, unknown> = { ...this.prefs };
    delete rest.translationDeepseek;
    delete rest.translationDeepseekApiKey;
    return {
      ...SETTINGS_DEFAULT,
      ...rest,
      translationDeepseek: this.deepseekPublicView(),
    };
  }

  /** 给界面/手机看的 DeepSeek 配置状态（不含密钥，只露末 4 位）。 */
  private deepseekPublicView(): NonNullable<HostPrefs["translationDeepseek"]> {
    const keyIsUsable = this.deepseekKeyIsBoundTo(normalizeDeepSeekBaseUrl(this.prefs.translationDeepseekBaseUrl));
    return {
      hasKey: keyIsUsable,
      keyHint: keyIsUsable ? deepseekKeyHint(this.deepseekApiKey) : "",
      baseUrl: normalizeDeepSeekBaseUrl(this.prefs.translationDeepseekBaseUrl),
      model: normalizeDeepSeekModel(this.prefs.translationDeepseekModel),
    };
  }

  private get translationProvider(): "dsh" | "deepseek" {
    return this.prefs.translationProvider === "deepseek" ? "deepseek" : "dsh";
  }

  private deepseekConfig(): { apiKey: string; baseUrl: string; model: string } {
    const baseUrl = normalizeDeepSeekBaseUrl(this.prefs.translationDeepseekBaseUrl);
    return {
      apiKey: this.deepseekKeyIsBoundTo(baseUrl) ? this.deepseekApiKey : "",
      baseUrl,
      model: normalizeDeepSeekModel(this.prefs.translationDeepseekModel),
    };
  }

  /** 设置页「测试连接」：可传未保存的密钥/地址/模型；只发探针，不发送聊天内容，也不写设置。 */
  async testDeepSeekConnection(
    input: { apiKey?: unknown; baseUrl?: unknown; model?: unknown } = {},
  ): Promise<{ ok: true; model: string; latencyMs: number }> {
    const typedKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    const apiKey = typedKey || this.deepseekApiKey;
    if (!apiKey) throw new TranslationError("请先填写 DeepSeek API 密钥");
    if (apiKey.length > 512) throw new TranslationError("DeepSeek API 密钥太长");
    const typedBase = typeof input.baseUrl === "string" ? input.baseUrl.trim() : "";
    const invalidBase = validateDeepSeekBaseUrl(typedBase);
    if (invalidBase) throw new TranslationError(invalidBase);
    const savedBaseUrl = normalizeDeepSeekBaseUrl(this.prefs.translationDeepseekBaseUrl);
    const baseUrl = normalizeDeepSeekBaseUrl(typedBase || savedBaseUrl);
    // Never send the host's saved secret to a caller-selected endpoint.
    if (!typedKey && this.deepseekApiKey &&
        (baseUrl !== savedBaseUrl || !this.deepseekKeyIsBoundTo(baseUrl))) {
      throw new TranslationError("当前 DeepSeek 密钥未绑定到该接口地址，请重新输入 API 密钥", 400);
    }
    const typedModel = typeof input.model === "string" ? input.model.trim() : "";
    const model = normalizeDeepSeekModel(typedModel || this.prefs.translationDeepseekModel);
    try {
      const result = await deepseekTestConnection({
        apiKey,
        baseUrl,
        model,
        ...(this.deepseekFetch ? { fetchImpl: this.deepseekFetch } : {}),
        timeoutMs: 15000,
      });
      return { ok: true, model: result.model, latencyMs: result.latencyMs };
    } catch (error) {
      if (error instanceof DeepSeekError) {
        throw new TranslationError(error.message, error.status === 400 ? 400 : 503);
      }
      throw new TranslationError(error instanceof Error ? error.message : "DeepSeek 连接测试失败", 503);
    }
  }

  private seedConversations(): void {
    const now = Date.now();
    const existing = this.store.conversations();
    if (existing.length === 0) {
      this.store.saveConversation({ id: "chat", title: "聊天", kind: "chat", role: "", updatedAt: 0 });
      this.store.saveConversation({
        id: "ai:default", title: "大肥鱼", kind: "ai",
        role: "住在鲸聊里的鲸鱼，说话短、口语，像熟人不像助手", updatedAt: now,
      });
      return;
    }
    for (const conversation of existing) {
      if (conversation.id === "ai:default" && conversation.title === "AI · 鲸鲸") {
        this.store.saveConversation({ ...conversation, title: "大肥鱼", role: "住在鲸聊里的鲸鱼，说话短、口语，像熟人不像助手" });
      }
    }
  }

  private deriveSession(): void {
    const current = this.peer;
    if (!current) return;
    try {
      const peerKey = fromB64(current.publicKeyBase64);
      this.sessionSecret = deriveSessionSecret(this.identity, peerKey);
      this.channel = SecureChannel.forHost(this.sessionSecret);
    } catch (error) {
      log(this.paths, "会话密钥推导失败: " + String(error));
    }
  }

  sortedConversations(): ConversationInfo[] {
    const sorted = [...this.conversations];
    sorted.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "chat" ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
    return sorted;
  }

  messagesOf(chatId: string): WhaleMessage[] {
    return this.messages.filter((m) => m.chatId === chatId);
  }

  // ---------------- 生命周期 ----------------

  start(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("HostService 已释放"));
    if (this.stopPromise) return this.stopPromise.then(() => this.start());
    if (this.startPromise) return this.startPromise;
    if (this.state === "running") return Promise.resolve();
    this.stopRequested = false;
    const pending = Promise.resolve().then(() => this.startInternal());
    this.startPromise = pending;
    void pending.then(
      () => { if (this.startPromise === pending) this.startPromise = null; },
      () => { if (this.startPromise === pending) this.startPromise = null; },
    );
    return pending;
  }

  private async startInternal(): Promise<void> {
    // dispose() can win the microtask race after start() has queued this task.
    // Treat that as a cancelled start so stop() can still release all resources.
    if (this.disposed || this.stopRequested) return;
    if (this.state === "running") return;
    this.state = "starting";
    this.lastError = null;
    this.publish("status");
    try {
      this.lanIp = lanAddress();
      this.tlsIdentity = await loadOrCreateHostTlsIdentity(this.paths.root);
      await this.startWs();
      if (this.stopRequested || this.disposed) throw new Error("HostService 启动已取消");
      this.mediaServer = new MediaHttpServer({
        tls: this.requireTlsIdentity(),
        store: this.store,
        mediaDir: this.paths.mediaDir,
        storage: this.mediaStorage,
      listStickers: () => this.store.listStickers(),
      removeCustom: (id) => this.removeCustom(id),
      addSticker: (name, mediaId) => this.addSticker(name, mediaId),
      removeSticker: (id) => this.removeSticker(id),
      getPersona: () => this.personaMarkdown(),
      setPersona: (markdown) => this.savePersona(markdown),
      translations: (chatId) => this.translationsForChat(chatId),
      translate: (messageId, options) => this.requestTranslation(messageId, options),
      testTranslate: (input) => this.testDeepSeekConnection(input),
      sendSticker: (mediaId, name) => {
        // 手机发的表情包：直接进聊天流
        void this.addOutgoing({ type: "sticker", mediaId, name, size: 0 } as never, {
          chatId: "chat",
          sender: "mobile",
        }).catch(() => undefined);
      },
        authorize: (request) => this.authorizeMediaRequest(request),
        decoDir: this.decoDir,
      });
      await this.mediaServer.start(this.mediaPort);
      if (this.stopRequested || this.disposed) throw new Error("HostService 启动已取消");
      this.mediaPort = this.mediaServer.port;
      this.apiServer = new LocalApiServer(this);
      await this.apiServer.start(this.apiPort);
      if (this.stopRequested || this.disposed) throw new Error("HostService 启动已取消");
      this.apiPort = this.apiServer.port;
      this.state = "running";
      log(this.paths, "服务已启动 ws=" + this.wsPort + " media=" + this.mediaPort + " api=" + this.apiPort + " lan=" + this.lanIp);
      // 日历：启动先补 horizon、跑一次到点检查；早报由调度器首个 tick 检查（留出插件重连时间，方便 AI 生成）
      try {
        this.ensureCalendarHorizon();
        await this.calendarTick();
      } catch (error) {
        if (this.stopRequested || this.disposed) throw error;
        log(this.paths, "日历启动初始化失败: " + String(error));
      }
      if (this.stopRequested || this.disposed) throw new Error("HostService 启动已取消");
      this.startCalendarScheduler();
      // 节假日/节气数据：先同步载入内置+缓存，后台检查更新（不阻塞启动；vitest 环境默认不联网）
      void this.holiday.load().catch((error) => log(this.paths, "日历节日数据加载失败：" + String(error)));
    } catch (error) {
      const cancelled = this.stopRequested || this.disposed;
      this.state = cancelled ? "stopped" : "failed";
      this.lastError = cancelled ? null : String(error);
      if (!cancelled) log(this.paths, "服务启动失败: " + String(error));
      // Do not call stop(): stop() waits for this startPromise, which would deadlock.
      await this.stopInternal();
    }
    this.publish("status");
  }

  stop(): Promise<void> {
    if (this.disposed && this.disposePromise) return this.disposePromise;
    if (this.stopPromise) return this.stopPromise;
    this.stopRequested = true;
    const starting = this.startPromise;
    const pending = Promise.resolve().then(async () => {
      // A start may still be binding WS/media/API listeners. Wait for it to
      // either finish or roll back before taking the server references down.
      if (starting) await starting;
      await this.stopInternal();
    });
    this.stopPromise = pending;
    void pending.then(
      () => { if (this.stopPromise === pending) this.stopPromise = null; },
      () => { if (this.stopPromise === pending) this.stopPromise = null; },
    );
    return pending;
  }

  private async stopInternal(): Promise<void> {
    await this.stopCalendarScheduler();
    this.shutdownTranslations();
    this.holiday.close();
    this.deepseekStatusService.stop();
    this.uiOnline = false;
    this.calendar.shutdown();
    // A host may have several paired phones plus unauthenticated handshakes.
    // Closing only this.socket (the most recently attached socket) can leave
    // other clients alive and make WebSocketServer.close() wait forever.
    this.closeWebSocketClients();
    // Finish already-accepted frames before callers dispose the SQLite store.
    // The queue catches individual failures, so awaiting it is safe during shutdown.
    await this.frameQueue;
    await new Promise<void>((resolve) => {
      if (!this.wss) return resolve();
      this.wss.close(() => resolve());
    });
    this.wss = null;
    await new Promise<void>((resolve) => {
      if (!this.wsServer) return resolve();
      this.wsServer.close(() => resolve());
    });
    this.wsServer = null;
    await this.mediaServer?.stop();
    this.mediaServer = null;
    await this.apiServer?.stop();
    this.apiServer = null;
    if (this.state !== "failed") this.state = "stopped";
    this.publish("status");
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.deepseekStatusService.stop();
    const pending = this.stop().then(() => {
      this.store.close();
    });
    this.disposePromise = pending;
    return pending;
  }

  /** Immediately release every tracked and not-yet-authenticated WebSocket client. */
  private closeWebSocketClients(): void {
    for (const client of this.wss?.clients ?? []) {
      try {
        client.close(1001, "host-shutdown");
        client.terminate();
      } catch {
        // The peer may already be gone.
      }
    }
    this.connections.clear();
    this.socket = null;
    this.channel = null;
    this.sessionSecret = null;
    this.phoneOnline = false;
    this.peerTyping = false;
  }

  private async startWs(): Promise<void> {
    const tls = this.requireTlsIdentity();
    const server = createHttpsServer({ key: tls.key, cert: tls.cert, minVersion: "TLSv1.2" }, (request: IncomingMessage, response: ServerResponse) => {
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.end("whalechat-ws");
    });
    const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
    server.on("upgrade", (request, socket, head) => {
      wss.handleUpgrade(request, socket, head, (ws) => this.attach(ws));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", (error) => {
        server.close();
        reject(error);
      });
      server.listen(this.wsPort, "0.0.0.0", () => {
        const address = server.address();
        if (address && typeof address === "object") this.wsPort = address.port;
        resolve();
      });
    });
    this.wsServer = server;
    this.wss = wss;
  }

  // ---------------- 配对 ----------------

  beginPairing(): PairingSession {
    const session = createPairingSession({
      lanIp: this.lanIp,
      wsPort: this.wsPort,
      publicKeyBase64: this.publicKeyBase64,
      deviceName: this.deviceName,
      tlsCertSha256Fingerprint: this.requireTlsIdentity().fingerprint,
    });
    this.pairing = session;
    this.publish("pairing");
    return session;
  }

  cancelPairing(): void {
    this.pairing = null;
    this.publish("pairing");
  }

  /** 解除配对：给 deviceId 就只踢那台，不给就全解。 */
  async unpair(deviceId?: string): Promise<void> {
    if (!deviceId) {
      this.store.clearPeer();
      this.refreshMediaTokens();
      // Unpairing every device must close every paired socket, not only the
      // most recently attached connection stored in this.socket.
      const sockets = new Set(this.connections.keys());
      if (this.socket) sockets.add(this.socket);
      for (const socket of sockets) {
        try {
          socket.close(1008, "unpaired");
        } catch {
          // 已断开
        }
      }
      this.connections.clear();
      this.peer = null;
      this.channel = null;
      this.sessionSecret = null;
      this.phoneOnline = false;
      this.socket = null;
      this.publish("peer");
      return;
    }
    this.store.removePeer(deviceId);
    this.refreshMediaTokens();
    for (const [socket, entry] of this.connections) {
      if (entry.peer.deviceId !== deviceId) continue;
      this.connections.delete(socket);
      try {
        socket.close();
      } catch {
        // 已断开
      }
    }
    if (this.peer?.deviceId === deviceId) {
      this.peer = this.store.listPeers()[0] ?? null;
      this.channel = null;
      this.sessionSecret = null;
    }
    this.phoneOnline = this.connections.size > 0;
    this.publish("peer");
  }

  /** 已配对设备列表（给设置页用）。 */
  listDevices(): { deviceId: string; name: string; pairedAt: number; online: boolean }[] {
    const online = new Set([...this.connections.values()].map((entry) => entry.peer.deviceId));
    return this.store.listPeers().map((peer) => ({
      deviceId: peer.deviceId,
      name: peer.name,
      pairedAt: peer.pairedAt,
      online: online.has(peer.deviceId),
    }));
  }

  // ---------------- WebSocket ----------------

  private attach(socket: WebSocket): void {
    this.socket = socket;
    this.channel = null;
    // Keep the host-wide queue across socket attaches: resetting it here can let
    // frames from an older connection continue concurrently with a new connection.
    socket.on("message", (data: Buffer) => {
      this.frameQueue = this.frameQueue
        .then(() => this.onSocketData(socket, data.toString()))
        .catch((error: unknown) => log(this.paths, "帧处理异常: " + String(error)));
    });
    socket.on("close", () => this.onSocketClosed(socket));
    socket.on("error", () => this.onSocketClosed(socket));
  }

  private onSocketClosed(socket: WebSocket): void {
    this.connections.delete(socket);
    if (this.socket === socket) {
      this.socket = null;
      this.channel = null;
    }
    this.phoneOnline = this.connections.size > 0;
    this.peerTyping = false;
    this.publish("status");
  }

  private async onSocketData(socket: WebSocket, raw: string): Promise<void> {
    let json: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      json = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    try {
      if ("e" in json && "c" in json) {
        const entry = this.connections.get(socket);
        if (!entry) {
          this.rawSend(socket, { v: 1, type: "error", body: { code: "unpaired", message: "设备未配对" } });
          socket.close();
          return;
        }
        const clear = entry.channel.open(json);
        await this.onFrame(socket, frameFromJson(clear));
        return;
      }
      const rawType = typeof json.type === "string" ? json.type : "";
      const rawBody = json.body && typeof json.body === "object" && !Array.isArray(json.body)
        ? json.body as Record<string, unknown>
        : {};
      const helloMissingProof = rawType === "hello" &&
        (typeof rawBody.clientNonce !== "string" || !rawBody.clientNonce ||
          typeof rawBody.proof !== "string" || !rawBody.proof);
      const pairingMissingNonce = rawType === "pair.request" &&
        (typeof rawBody.clientNonce !== "string" || !rawBody.clientNonce);
      if (helloMissingProof || pairingMissingNonce) {
        this.rawSend(socket, {
          v: 1,
          type: "error",
          body: {
            code: "client_upgrade_required",
            message: "客户端版本过旧。请同时升级 Windows 主机与 Android 到 v2.1.0，再重新扫描二维码配对。",
          },
        });
        socket.close(4001, "client_upgrade_required");
        return;
      }
      const frame = frameFromJson(json);
      // Only hello / pair.request are allowed in clear text. Every operational frame
      // must be authenticated by this socket's own paired SecureChannel.
      if (this.connections.has(socket) || (frame.type !== "hello" && frame.type !== "pair.request")) {
        this.rawSend(socket, { v: 1, type: "error", body: { code: "unauthorized", message: "操作帧必须使用已配对设备的加密通道" } });
        socket.close();
        return;
      }
      await this.onFrame(socket, frame);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(this.paths, "协议错误: " + message);
      this.rawSend(socket, { v: 1, type: "error", body: { code: "protocol", message } });
    }
  }

  private async onFrame(socket: WebSocket, frame: WireFrame): Promise<void> {
    const connection = this.connections.get(socket);
    const deletionSyncPending = Boolean(
      connection && (
        connection.fullSyncRequired ||
        (connection.deletionSyncRequired &&
          (!connection.deletionSnapshotAcked || connection.deletionSnapshotId !== null))
      ),
    );
    if (
      deletionSyncPending &&
      frame.type !== "deletion.snapshot.ack" &&
      frame.type !== "deletions.ack" &&
      frame.type !== "ack" &&
      frame.type !== "sync.req" &&
      frame.type !== "sync.complete" &&
      frame.type !== "ping"
    ) {
      log(this.paths, "删除同步屏障拒绝帧 type=" + frame.type +
        " fullSyncRequired=" + String(connection?.fullSyncRequired ?? false) +
        " deletionSyncRequired=" + String(connection?.deletionSyncRequired ?? false) +
        " snapshotAcked=" + String(connection?.deletionSnapshotAcked ?? false) +
        " snapshotPending=" + String(connection?.deletionSnapshotId !== null));
      this.sendToSocket(socket, {
        type: "error",
        code: "deletion_sync_required",
        message: "请先完成删除记录同步，再发送消息或执行更改",
      });
      return;
    }
    switch (frame.type) {
      case "hello":
        await this.onHello(socket, frame);
        return;
      case "pair.request":
        await this.onPairRequest(socket, frame);
        return;
      case "msg":
        await this.onIncomingMessage(frame.message, this.connections.get(socket)?.peer.deviceId);
        return;
      case "ack":
        this.onAck(frame, socket);
        return;
      case "delete": {
        const deviceId = this.connections.get(socket)?.peer.deviceId;
        const messageId = typeof frame.messageId === "string" ? frame.messageId : "";
        if (!deviceId || !messageId) {
          this.sendToSocket(socket, { type: "error", code: "message_delete_invalid", message: "删除请求无效" });
          return;
        }
        const target = this.findMessage(messageId);
        if (target && !this.canDeviceDeleteMessage(target, deviceId)) {
          this.sendToSocket(socket, { type: "error", code: "message_delete_denied", message: "只能删除当前设备发送的消息" });
          return;
        }
        // A repeated delete is already fully represented by the durable tombstone.
        // Do not reopen the snapshot barrier or create a second delivery cycle.
        if (!target && this.store.hasDeletion(messageId)) return;
        // Unknown IDs must not let one paired device create deletion tombstones for another.
        if (!target) {
          this.sendToSocket(socket, { type: "error", code: "message_delete_not_found", message: "消息不存在或不属于当前设备" });
          return;
        }
        this.deleteMessage(messageId, deviceId);
        return;
      }
      case "deletions.ack": {
        const deviceId = this.connections.get(socket)?.peer.deviceId;
        if (deviceId) this.store.acknowledgeDeletions(deviceId, frame.ids);
        return;
      }
      case "deletion.snapshot.ack": {
        const entry = this.connections.get(socket);
        if (!entry || entry.deletionSnapshotId !== frame.snapshotId) return;
        const accepted = this.store.acknowledgeDeletionCursor(
          entry.peer.deviceId,
          frame.generation,
          frame.through,
        );
        if (!accepted) {
          this.pushDeletionSnapshot(socket);
          return;
        }
        entry.deletionSnapshotId = null;
        const state = this.store.deletionLedgerState();
        if (frame.generation === state.generation && frame.through >= state.currentSequence) {
          entry.deletionSnapshotAcked = true;
          // A full-history reset is a separate barrier. Keep ordinary requests gated
          // until the final sync page has been acknowledged by the host.
          entry.deletionSyncRequired = entry.fullSyncRequired;
        } else {
          entry.deletionSnapshotAcked = false;
          entry.deletionSyncRequired = true;
          this.pushDeletionSnapshot(socket);
        }
        return;
      }
      case "sync.complete": {
        const entry = this.connections.get(socket);
        if (!entry || !entry.fullSyncRequired || !entry.historySyncReady || !entry.deletionSnapshotAcked ||
            frame.generation !== this.store.deletionLedgerState().generation ||
            frame.cursor !== entry.historySyncTarget || frame.cursor > this.maxSeq) return;
        entry.fullSyncRequired = false;
        entry.historySyncStarted = false;
        entry.historySyncReady = false;
        entry.historySyncCursor = 0;
        // This completion is accepted only after the current snapshot ACK and the
        // final contiguous history page. Close the complete barrier as one transition.
        entry.deletionSnapshotId = null;
        entry.deletionSnapshotAcked = true;
        entry.deletionSyncRequired = false;
        this.sendToSocket(socket, {
          type: "sync.complete.ack",
          generation: frame.generation,
          cursor: frame.cursor,
        });
        return;
      }
      case "typing":
        this.peerTyping = frame.typing;
        this.publish("typing");
        return;
      case "sync.req": {
        const entry = this.connections.get(socket);
        if (entry?.fullSyncRequired && frame.after === 0) {
          entry.historySyncStarted = true;
          entry.historySyncReady = false;
          entry.historySyncCursor = 0;
        }
        if (entry?.fullSyncRequired &&
            (!entry.historySyncStarted || frame.after !== entry.historySyncCursor)) {
          entry.historySyncReady = false;
          this.sendToSocket(socket, {
            type: "error",
            code: "full_sync_cursor_invalid",
            message: "全量历史同步分页游标不连续，请从头重新同步",
          });
          return;
        }
        const found = this.store.after(frame.after, frame.limit);
        const cursor = found.length ? found[found.length - 1]!.seq : frame.after;
        const hasMore = found.length >= frame.limit;
        if (entry?.fullSyncRequired) {
          entry.historySyncCursor = cursor;
          entry.historySyncReady = !hasMore;
        }
        this.sendToSocket(socket, {
          type: "sync.res",
          messages: found,
          cursor,
          hasMore,
        });
        return;
      }
      case "space":
        await this.onSpace(frame.op, frame.payload, socket);
        return;
      case "deco":
        await this.onDeco(frame.op, frame.payload, socket);
        return;
      case "calendar":
        await this.onCalendarFrame(socket, frame.op, frame.payload);
        return;
      case "deepseek-status": {
        if (frame.op === "refresh") {
          // 不 await：手动刷新最多等 10 秒，不能占住这条连接的帧队列；结果统一走 broadcast。
          void this.refreshDeepseekStatus().catch(() => undefined);
          return;
        }
        // 首次 get 会启动后台轮询；先把当前（可能还是 unknown/checking）状态回给请求方，稍后广播更新。
        this.sendToSocket(socket, { type: "deepseek-status", status: this.deepseekStatus() as unknown as Json });
        return;
      }
      case "ping":
        this.sendToSocket(socket, { type: "pong" });
        return;
      case "conversation.create": {
        // 手机端建会话：群聊已经删掉，只建 AI 会话。参数可能平铺，也可能在 body 里
        const raw = frame as unknown as Record<string, unknown> & { body?: Record<string, unknown> };
        const src = (raw.body ?? raw) as Record<string, unknown>;
        const created = await this.createConversation(
          String(src.title ?? ""),
          String(src.role ?? ""),
          conversationFieldsFrom(src),
        );
        this.sendToSocket(socket, { type: "conversation.created", conversation: created });
        await this.pushConversations();
        return;
      }
      default:
        log(this.paths, "主机不认识这个帧: " + frame.type);
    }
  }

  /** 手机上的空间：一条 space 帧处理所有读写。 */
  private async onSpace(op: string, payload: Record<string, unknown>, socket: WebSocket): Promise<void> {
    log(this.paths, "space op=" + op);
    if (op === "conversation.delete") {
      this.sendToSocket(socket, {
        type: "error",
        code: "conversation_delete_denied",
        message: "请在电脑端删除 AI 会话，以便为所有设备写入永久删除记录",
      });
      return;
    }
    if (op === "message.edit") {
      const id = typeof payload.id === "string" ? payload.id : "";
      const body = typeof payload.text === "string" ? payload.text : "";
      const deviceId = this.connections.get(socket)?.peer.deviceId;
      if (!id || !body.trim() || !deviceId) {
        this.sendToSocket(socket, { type: "error", code: "message_edit_invalid", message: "编辑请求无效" });
        return;
      }
      const updated = this.editMessage(id, body, deviceId);
      if (!updated) {
        this.sendToSocket(socket, { type: "error", code: "message_edit_denied", message: "无法编辑这条消息" });
      }
      return;
    }
    if (op === "message.undo") {
      const raw = payload.ids;
      const ids = Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];
      const deviceId = this.connections.get(socket)?.peer.deviceId;
      if (!deviceId) {
        this.sendToSocket(socket, { type: "error", code: "message_undo_invalid", message: "无法识别当前设备" });
        return;
      }
      const result = this.undoDelete(ids, deviceId);
      if (result.denied) {
        this.sendToSocket(socket, { type: "error", code: "message_undo_denied", message: "只能撤销当前设备执行的删除" });
        return;
      }
      this.sendToSocket(socket, { type: "space", op: "message.undo", payload: { restored: result.restored } });
      return;
    }
    if (op === "conversation.create") {
      await this.createConversation(String(payload.title ?? ""), String(payload.role ?? ""), conversationFieldsFrom(payload));
      await this.pushConversations();
      return;
    }
    if (op === "conversation.update") {
      const id = typeof payload.id === "string" ? payload.id.trim() : "";
      if (!id) return;
      const fields = conversationFieldsFrom(payload);
      const updated = this.updateConversation(id, {
        title: typeof payload.title === "string" ? payload.title : undefined,
        role: typeof payload.role === "string" ? payload.role : undefined,
        ...fields,
      });
      if (!updated) log(this.paths, "手机端更新会话失败：找不到 " + id);
      await this.pushConversations();
      return;
    }
    await handleSpace(
      {
        store: this.store,
        send: (frame: WireFrame) => this.send(frame),
        deleteConversation: (id: string) => this.deleteConversation(id),
        pushConversations: () => this.pushConversations(),
        notifyMomentsChanged: () => this.notifyMomentsChanged(),
        prefsJson: () => this.prefsJson(),
        savePrefs: (patch: Record<string, unknown>) => {
          // Update trust and saved DeepSeek credentials/endpoints are desktop-only settings.
          // A paired phone must never redirect Host translation traffic or alter its secret.
          const safePatch = { ...patch };
          delete safePatch.updateFeed;
          delete safePatch.translationDeepseek;
          delete safePatch.translationDeepseekApiKey;
          delete safePatch.translationDeepseekBaseUrl;
          return this.savePrefs(safePatch as HostPrefs);
        },
      },
      op,
      payload,
    );
  }

  /** 手机上的装扮：一条 deco 帧处理所有读写。 */
  private async onDeco(op: string, payload: Record<string, unknown>, socket: WebSocket): Promise<void> {
    await handleDeco(
      {
        catalog: this.catalog,
        enabled: () => this.decoEnabled,
        getSelection: (ownerId) => this.decorationSelection(ownerId),
        setSelection: (ownerId, selection) => {
          this.store.setDecoration(ownerId, JSON.stringify(selection));
        },
        stateFor: (viewerId) => this.decoStateFor(viewerId),
        pushState: () => this.pushDecoState(),
        setAvatar: (ownerId, mediaId) => this.setAvatar(ownerId, mediaId),
        hasMedia: (mediaId) => this.hasMedia(mediaId),
        addCustom: (input) => this.addCustom(input),
        removeCustom: (id) => this.removeCustom(id),
        publish: (topic, data) => this.publish(topic, data),
        viewerOf: (target) => {
          const entry = this.connections.get(target as WebSocket);
          return entry?.peer.deviceId ?? "mobile";
        },
        socketOf: (target) => target,
        sendTo: (target, frame) => {
          const entry = this.connections.get(target as WebSocket);
          if (!entry) return;
          try {
            const sealed: SealedFrame = entry.channel.seal(frameToJson(frame));
            (target as WebSocket).send(JSON.stringify(sealed));
          } catch (error) {
            log(this.paths, "回装扮失败: " + String(error));
          }
        },
        log: (message) => log(this.paths, message),
      },
      op,
      payload,
      socket,
    );
  }

  /**
   * 手机上的日历：一条 calendar 帧走所有读写，复用 calendar service 的同一套业务逻辑。
   * op 用短名：get / save / complete / snooze / delete；入站也兼容 "calendar.get" 这种带前缀的写法。
   * 成功：saved / state；失败：error { message }（只回给请求方）；写成功后 service 已广播 refresh 给所有手机。
   */
  private async onCalendarFrame(socket: WebSocket, rawOp: string, payload: Record<string, unknown>): Promise<void> {
    const op = rawOp.startsWith("calendar.") ? rawOp.slice("calendar.".length) : rawOp;
    const reply = (nextOp: string, data: Record<string, unknown>): void => {
      this.sendToSocket(socket, { type: "calendar", op: nextOp, payload: data });
    };
    try {
      switch (op) {
        case "get": {
          const state = this.calendarState(payload.from, payload.to);
          this.sendToSocket(socket, { type: "calendar", op: "state", payload: state as unknown as Json });
          return;
        }
        case "save": {
          const id = payload.id;
          if (id !== undefined && id !== null && id !== "") {
            // 有 id = 编辑（author 不变；scope 缺省 single）
            const { item } = this.updateCalendarItem(payload);
            reply("saved", { ok: true, id: item.id, item });
          } else {
            // 无 id = 新建：author 固定 mobile（忽略客户端传的 author）
            const { item } = this.createCalendarItem({ ...payload, author: "mobile" });
            reply("saved", { ok: true, id: item.id, item });
          }
          return;
        }
        case "complete": {
          const item = this.completeCalendarItem(payload.id, payload.done);
          reply("saved", { ok: true, id: item.id, item });
          return;
        }
        case "snooze": {
          const item = this.snoozeCalendarItem(payload.id, payload.minutes);
          reply("saved", { ok: true, id: item.id, item });
          return;
        }
        case "delete": {
          const removed = this.deleteCalendarItem(payload.id, payload.scope);
          const id = typeof payload.id === "string" ? payload.id.trim() : "";
          reply("saved", { ok: true, id, removed: removed.removed });
          return;
        }
        default:
          reply("error", { message: "不认识的日历操作：" + rawOp });
      }
    } catch (error) {
      const message = error instanceof CalendarError ? error.message : error instanceof Error ? error.message : String(error);
      reply("error", { message });
    }
  }

  /** 只给某一条手机连接回帧（WS 日历的 state/保存结果/错误都按请求方定向发送）。 */
  private sendToSocket(socket: WebSocket, frame: WireFrame): void {
    const entry = this.connections.get(socket);
    if (!entry) {
      log(this.paths, "回日历帧失败：连接不在线");
      return;
    }
    try {
      const sealed: SealedFrame = entry.channel.seal(frameToJson(frame));
      socket.send(JSON.stringify(sealed));
    } catch (error) {
      log(this.paths, "回日历帧失败: " + String(error));
    }
  }

  private rotateDeletionGenerationForRecovery(): void {
    this.store.rotateDeletionGenerationForRestore();
    for (const [socket, connection] of this.connections) {
      connection.deletionSyncRequired = true;
      connection.deletionSnapshotAcked = false;
      connection.fullSyncRequired = true;
      connection.historySyncStarted = false;
      connection.historySyncReady = false;
      connection.historySyncCursor = 0;
      connection.historySyncTarget = this.maxSeq;
      this.sendToSocket(socket, {
        type: "welcome",
        serverName: this.deviceName,
        cursor: this.maxSeq,
        paired: true,
        deletionGeneration: this.store.deletionLedgerState().generation,
        deletionSequence: this.store.deletionLedgerState().currentSequence,
        deletionFence: this.store.deletionLedgerState().compactedThrough,
        deletionSyncRequired: true,
        fullSyncRequired: true,
        preserveLocalHistory: true,
      });
      this.pushDeletionSnapshot(socket);
    }
  }

  private async onHello(socket: WebSocket, hello: HelloFrame): Promise<void> {
    const known = this.store.findPeer(hello.deviceId) ?? (this.peer?.deviceId === hello.deviceId ? this.peer : null);
    if (!known) {
      this.rawSend(socket, {
        v: 1, type: "error",
        body: { code: "unpaired", message: "这台电脑还不认识这个设备，请重新扫码配对" },
      });
      socket.close();
      return;
    }
    const check = checkHello(known.publicKeyBase64, this.identity);
    if (!check.ok) {
      log(this.paths, check.message);
      socket.close();
      return;
    }
    let clientNonce: Buffer;
    try {
      clientNonce = fromB64(hello.clientNonce ?? "");
      if (clientNonce.length !== 32) throw new Error("client nonce length");
    } catch {
      this.rawSend(socket, { v: 1, type: "error", body: { code: "handshake", message: "客户端握手随机数无效，请升级客户端" } });
      socket.close(1008, "invalid-client-nonce");
      return;
    }
    let proofValid = false;
    try {
      proofValid = verifyClientHelloProof(
        check.secret,
        hello.deviceId,
        clientNonce,
        fromB64(hello.proof ?? ""),
      );
    } catch {
      proofValid = false;
    }
    if (!proofValid) {
      this.rawSend(socket, { v: 1, type: "error", body: { code: "unauthorized", message: "设备身份验证失败，请重新配对" } });
      socket.close(1008, "invalid-device-proof");
      return;
    }
    const nonceHash = createHash("sha256").update(clientNonce).digest("base64");
    if (!this.store.consumeDeviceHelloNonce(known.deviceId, nonceHash)) {
      this.rawSend(socket, { v: 1, type: "error", body: { code: "replay", message: "检测到重复的设备握手，请重新连接" } });
      socket.close(1008, "replayed-client-nonce");
      return;
    }
    const sessionKey = randomBytes(64);
    const wrapped = wrapSessionSecret(check.secret, sessionKey, clientNonce);
    const channel = SecureChannel.forHost(sessionKey);
    const appVersion = hello.appVersion ?? "";
    // Every accepted v1.5 handshake proves possession of the paired secret and includes
    // the nonce/proof fields required by the deletion snapshot protocol. Never downgrade
    // this security capability based on the peer-controlled appVersion string.
    const usesDeletionBarrier = true;
    let ledger = this.store.deletionLedgerState();
    let validation = usesDeletionBarrier
      ? this.store.validateDeletionCursor(known.deviceId, hello.deletionGeneration, hello.deletionCursor ?? 0)
      : null;
    const messageCursorAhead = Number.isSafeInteger(hello.since) && hello.since > this.maxSeq;
    const messageAtClientCursor = Number.isSafeInteger(hello.since) && hello.since > 0
      ? this.store.messageIdAtSeq(hello.since)
      : null;
    const messageCursorIdentityMismatch = Boolean(
      hello.lastMessageId && hello.lastMessageId !== messageAtClientCursor,
    );
    const forgedDeletionCursor =
      validation?.reason === "ahead-of-ack" && hello.deletionGeneration === ledger.generation;
    if (usesDeletionBarrier && (messageCursorAhead || forgedDeletionCursor || messageCursorIdentityMismatch)) {
      // A host DB restored from an older backup, or a peer claiming a cursor the
      // host never delivered, starts a new epoch. Preserve permanent deleted IDs
      // and force every modern peer through a fresh full snapshot.
      this.rotateDeletionGenerationForRecovery();
      ledger = this.store.deletionLedgerState();
      validation = this.store.validateDeletionCursor(known.deviceId, hello.deletionGeneration, hello.deletionCursor ?? 0);
    }
    const fullSyncRequired = usesDeletionBarrier && (
      !validation?.valid || messageCursorAhead || forgedDeletionCursor ||
      messageCursorIdentityMismatch || hello.fullSyncPending === true
    );
    const deletionSyncRequired = usesDeletionBarrier && (fullSyncRequired || (hello.deletionCursor ?? 0) < ledger.currentSequence);
    if (usesDeletionBarrier && validation?.valid && hello.deletionGeneration) {
      // A client may have committed the snapshot locally while its ACK was lost.
      // Accept that cursor only when it does not exceed a snapshot actually sent by this host.
      this.store.acknowledgeDeletionCursor(known.deviceId, hello.deletionGeneration, hello.deletionCursor ?? 0);
    }
    this.sessionSecret = check.secret;
    this.peer = known;
    this.refreshMediaTokens();
    this.channel = channel;
    this.phoneOnline = true;
    this.connections.set(socket, {
      peer: known,
      channel,
      appVersion,
      deletionSyncRequired,
      deletionSnapshotId: null,
      deletionSnapshotAcked: false,
      fullSyncRequired,
      historySyncStarted: false,
      historySyncReady: false,
      historySyncCursor: 0,
      historySyncTarget: this.maxSeq,
    });
    this.publish("status");
    this.rawSend(socket, {
      v: 1,
      type: "session.init",
      body: {
        clientNonce: hello.clientNonce,
        nonce: wrapped.nonce,
        ciphertext: wrapped.ciphertext,
        tag: wrapped.tag,
      },
    });
    this.sendToSocket(socket, {
      type: "welcome",
      serverName: this.deviceName,
      cursor: this.maxSeq,
      paired: true,
      ...(usesDeletionBarrier ? {
        deletionGeneration: ledger.generation,
        deletionSequence: ledger.currentSequence,
        deletionFence: ledger.compactedThrough,
        deletionSyncRequired,
        fullSyncRequired,
        preserveLocalHistory: fullSyncRequired,
      } : {}),
    });
    if (usesDeletionBarrier) {
      if (deletionSyncRequired) this.pushDeletionSnapshot(socket);
    } else {
      this.pushDeletions(socket);
    }
    this.pushConversations();
    this.pushDecoState();
  }

  /** 把删过的消息 id 告诉对端，别让它本地一直挂着已经删掉的副本。 */
  /** Send a generation-bound, paged snapshot; no per-ID compaction is enabled. */
  private pushDeletionSnapshot(socket: WebSocket): void {
    const entry = this.connections.get(socket);
    if (!entry) return;
    const state = this.store.deletionLedgerState();
    const ids = this.store.allDeletedMessageIds();
    const pages = Math.max(1, Math.ceil(ids.length / 500));
    const snapshotId = randomUUID();
    if (!this.store.markDeletionEventsDelivered(entry.peer.deviceId, state.generation, state.currentSequence)) return;
    entry.deletionSyncRequired = true;
    entry.deletionSnapshotAcked = false;
    entry.deletionSnapshotId = snapshotId;
    for (let page = 0; page < pages; page += 1) {
      this.sendToSocket(socket, {
        type: "deletion.snapshot",
        snapshotId,
        generation: state.generation,
        through: state.currentSequence,
        page,
        pages,
        ids: ids.slice(page * 500, (page + 1) * 500),
      });
    }
  }

  private pushDeletions(socket: WebSocket, includeHistory = false): void {
    const deviceId = this.connections.get(socket)?.peer.deviceId;
    if (!deviceId) return;
    // A fresh pairing gets the full deletion ledger because its new device ID has
    // no ACK history, while previously paired devices only need pending tombstones.
    const ids = includeHistory ? this.store.allDeletedMessageIds() : this.store.deletedMessageIds(deviceId);
    // Bound frame size; each batch remains pending for this device until its own ACK arrives.
    for (let offset = 0; offset < ids.length; offset += 500) {
      this.sendToSocket(socket, { type: "deletions", ids: ids.slice(offset, offset + 500) });
    }
  }

  private async onPairRequest(socket: WebSocket, request: PairRequestFrame): Promise<void> {
    const check = checkPairRequest(this.pairing, request.token, request.devicePublicKey, this.identity);
    if (!check.ok) {
      this.rawSend(socket, { v: 1, type: "error", body: { code: check.code, message: check.message } });
      socket.close();
      return;
    }
    let clientNonce: Buffer;
    try {
      clientNonce = fromB64(request.clientNonce ?? "");
      if (clientNonce.length !== 32) throw new Error("client nonce length");
    } catch {
      this.rawSend(socket, { v: 1, type: "error", body: { code: "handshake", message: "客户端握手随机数无效，请升级客户端" } });
      socket.close(1008, "invalid-client-nonce");
      return;
    }
    const sessionKey = randomBytes(64);
    const wrapped = wrapSessionSecret(check.secret, sessionKey, clientNonce);
    const channel = SecureChannel.forHost(sessionKey);
    const peerKey = check.peerKey;
    const nextPeer: Peer = {
      deviceId: "dev_" + randomToken(6),
      name: request.deviceName.trim() || "手机",
      publicKeyBase64: peerKey.toString("base64"),
      pairedAt: Date.now(),
    };
    this.store.savePeer(nextPeer);
    this.refreshMediaTokens();
    this.peer = nextPeer;
    this.sessionSecret = check.secret;
    this.channel = channel;
    const appVersion = request.appVersion ?? "";
    const usesDeletionBarrier = true;
    await this.addOutgoing({ type: "system", text: nextPeer.name + " 已和这台电脑配对", code: "paired" }, { chatId: "chat" });
    this.connections.set(socket, {
      peer: nextPeer,
      channel,
      appVersion,
      deletionSyncRequired: usesDeletionBarrier,
      deletionSnapshotId: null,
      deletionSnapshotAcked: false,
      fullSyncRequired: usesDeletionBarrier,
      historySyncStarted: false,
      historySyncReady: false,
      historySyncCursor: 0,
      historySyncTarget: this.maxSeq,
    });
    this.pairing = null;
    this.phoneOnline = true;
    this.rawSend(socket, {
      v: 1, type: "pair.ok",
      body: {
        deviceId: nextPeer.deviceId,
        serverPublicKey: this.publicKeyBase64,
        pairedAt: nextPeer.pairedAt,
        clientNonce: request.clientNonce,
        nonce: wrapped.nonce,
        ciphertext: wrapped.ciphertext,
        tag: wrapped.tag,
      },
    });
    this.publish("peer");
    const ledger = this.store.deletionLedgerState();
    this.sendToSocket(socket, {
      type: "welcome",
      serverName: this.deviceName,
      cursor: this.maxSeq,
      paired: true,
      ...(usesDeletionBarrier ? {
        deletionGeneration: ledger.generation,
        deletionSequence: ledger.currentSequence,
        deletionFence: ledger.compactedThrough,
        deletionSyncRequired: true,
        fullSyncRequired: true,
        preserveLocalHistory: true,
      } : {}),
    });
    if (usesDeletionBarrier) this.pushDeletionSnapshot(socket);
    else this.pushDeletions(socket, true);
    this.pushConversations();
    this.pushDecoState();
    await this.addOutgoing({ type: "system", text: nextPeer.name + " 已和这台电脑配对", code: "paired" }, { chatId: "chat" });
  }

  // ---------------- 收发 ----------------

  private rawSend(socket: WebSocket, json: Record<string, unknown>): void {
    try {
      socket.send(JSON.stringify(json));
    } catch {
      // 连接已断
    }
  }

  send(frame: WireFrame): void {
    const json = frameToJson(frame);
    // Only sockets that completed pairing and have an authenticated connection entry
    // may receive host broadcasts. A raw WebSocket upgrade is not an authenticated peer.
    for (const [socket, entry] of this.connections) {
      try {
        const sealed: SealedFrame = entry.channel.seal(json);
        socket.send(JSON.stringify(sealed));
      } catch (error) {
        log(this.paths, "发送失败: " + String(error));
      }
    }
  }

  private async pushConversations(): Promise<void> {
    this.send({ type: "conversations", conversations: this.sortedConversations() });
  }

  async sendText(text: string, options: { replyTo?: string; chatId?: string } = {}): Promise<WhaleMessage> {
    return this.addOutgoing({ type: "text", text }, options);
  }

  async sendFromDsh(text: string, chatId?: string): Promise<WhaleMessage> {
    return this.addOutgoing({ type: "text", text: text.trim() }, { sender: "dsh", chatId });
  }

  async replyAsDsh(chatId: string, text: string, reasoning?: string): Promise<WhaleMessage> {
    return this.addOutgoing({ type: "text", text: text.trim() }, { sender: "dsh", chatId, reasoning });
  }

  async sendSticker(stickerId: string): Promise<WhaleMessage> {
    return this.addOutgoing({ type: "sticker", stickerId }, {});
  }

  /** 文字消息进 link preview；返回一条或多条（资源直链会变成原生消息，文字在两侧各自成条）。 */
  private async enrichPayloads(payload: MessagePayload): Promise<MessagePayload[]> {
    if (payload.type !== "text") return [payload];
    if (this.prefs.linkCards === false) return [payload];
    // Markdown 消息整条保留：URL 拆成卡片/资源会把表格、链接、代码块等语法拆断；
    // 由客户端整段渲染 Markdown，链接仍可点击。普通文本 URL 继续走卡片/资源逻辑。
    if (looksLikeMarkdown(payload.text ?? "")) return [payload];
    try {
      const result = await this.linkPreviewer.enrich(payload.text);
      return result.length ? result : [payload];
    } catch (error) {
      log(this.paths, "链接卡片处理失败，按纯文本发送：" + String(error).slice(0, 200));
      return [payload];
    }
  }

  private insertOutgoingMessage(
    payload: MessagePayload,
    options: { sender: string; senderId: string; chatId: string; replyTo?: string; reasoning?: string },
  ): WhaleMessage {
    const message: WhaleMessage = {
      id: newMessageId(),
      chatId: options.chatId,
      sender: options.sender,
      senderId: options.senderId,
      ts: Date.now(),
      seq: (this.maxSeq = this.store.nextSeq()),
      replyTo: options.replyTo,
      status: "sent",
      payload,
      reasoning: options.reasoning,
    };
    this.store.insert(message);
    this.store.touchConversation(message.chatId, message.ts);
    this.messages.push(message);
    const index = this.conversations.findIndex((c) => c.id === message.chatId);
    if (index >= 0) this.conversations[index] = { ...this.conversations[index]!, updatedAt: message.ts };
    this.publish("message", message);
    this.send({ type: "msg", message });
    return message;
  }

  async addOutgoing(
    payload: MessagePayload,
    options: { replyTo?: string; sender?: string; senderId?: string; chatId?: string; reasoning?: string } = {},
  ): Promise<WhaleMessage> {
    // sender 只认 pc / mobile / dsh：写错或漏写一律当电脑发的（AI 的消息必须显式传 dsh）
    const sender =
      options.sender === "dsh" || options.sender === "mobile" ? options.sender : "pc";
    const senderId = options.senderId ?? sender;
    const chatId = options.chatId ?? this.activeChatId;
    const payloads = await this.enrichPayloads(payload);
    let first: WhaleMessage | null = null;
    const inserted: WhaleMessage[] = [];
    for (let index = 0; index < payloads.length; index += 1) {
      const message = this.insertOutgoingMessage(payloads[index]!, {
        sender,
        senderId,
        chatId,
        replyTo: index === 0 ? options.replyTo : undefined,
        reasoning: index === 0 ? options.reasoning : undefined,
      });
      inserted.push(message);
      if (!first) first = message;
    }
    for (const message of inserted) this.maybeAutoTranslate(message);
    return first!;
  }

  /** All internal media producers share the same quota/atomic writer as HTTP uploads. */
  async saveMedia(bytes: Buffer, name: string, mime: string): Promise<MediaRecord> {
    return this.mediaStorage.saveMedia(bytes, name, mime);
  }

  mediaPathFor(mediaId: string): string {
    return path.join(this.paths.mediaDir, mediaId);
  }

  mediaRecord(mediaId: string): MediaRecord | null {
    return this.store.getMedia(mediaId);
  }

  private async onIncomingMessage(incoming: WhaleMessage, deviceId?: string): Promise<void> {
    if (incoming.sender !== "mobile") return;
    // Revocation can happen while link-preview/media enrichment is awaiting I/O.
    // Never accept a frame from a device that is no longer in the paired-device registry.
    if (deviceId && !this.store.findPeer(deviceId)) return;

    // A mobile client may retransmit when an ACK was lost. Treat message IDs as idempotency keys:
    // replay the canonical stored message and ACK without allocating a new sequence or unread count.
    const existing = this.store.messageById(incoming.id);
    if (existing) {
      this.send({ type: "msg", message: existing });
      this.send({ type: "ack", messageId: incoming.id, status: "delivered" });
      return;
    }

    const senderId = deviceId ?? incoming.senderId ?? "mobile";
    const chatId = incoming.chatId || "chat";
    const payloads = await this.enrichPayloads(incoming.payload);

    // Revalidate after asynchronous enrichment: an administrator may have revoked
    // this device while the network operation was in flight. The mobile client can
    // re-pair and retry under a new device identity if it is still authorized.
    if (deviceId && !this.store.findPeer(deviceId)) return;

    // A delete may arrive while link-preview enrichment is awaiting network I/O.
    // Never let that stale in-flight message recreate a row behind its tombstone.
    if (this.store.hasDeletion(incoming.id)) {
      this.deleteMessage(incoming.id);
      this.send({ type: "ack", messageId: incoming.id, status: "delivered" });
      return;
    }

    // Re-check after async enrichment: two concurrent retransmissions can both pass the first check.
    const raced = this.store.messageById(incoming.id);
    if (raced) {
      this.send({ type: "msg", message: raced });
      this.send({ type: "ack", messageId: incoming.id, status: "delivered" });
      return;
    }

    this.unread += 1;
    this.unreadByChat[chatId] = (this.unreadByChat[chatId] ?? 0) + 1;
    const inserted: WhaleMessage[] = [];
    for (let index = 0; index < payloads.length; index += 1) {
      const stored: WhaleMessage = {
        ...incoming,
        id: index === 0 ? incoming.id : newMessageId(),
        senderId,
        chatId,
        seq: (this.maxSeq = this.store.nextSeq()),
        status: "delivered",
        payload: payloads[index]!,
        replyTo: index === 0 ? incoming.replyTo : undefined,
        reasoning: index === 0 ? incoming.reasoning : undefined,
      };
      this.store.insert(stored);
      this.store.touchConversation(stored.chatId, stored.ts);
      this.messages.push(stored);
      this.publish("message", stored);
      this.send({ type: "msg", message: stored });
      inserted.push(stored);
    }
    for (const stored of inserted) this.maybeAutoTranslate(stored);
    // 回执对应用户发出去的那条（第一条保留原 id）；额外拆出来的资源消息不需要再回执
    this.send({ type: "ack", messageId: incoming.id, status: "delivered" });
  }

  /** 收发相关的依赖包，给 receipts-service 用（保持消息数组引用不变）。 */
  private receiptDeps(): ReceiptDeps {
    return {
      store: this.store,
      send: (frame) => this.send(frame),
      publish: (topic, payload) => this.emit("event", { type: topic, data: payload }),
      messages: () => this.messages,
      replace: (id, patch) => {
        const index = this.messages.findIndex((m) => m.id === id);
        if (index >= 0) this.messages[index] = { ...this.messages[index]!, ...patch };
      },
      clearUnread: () => {
        this.unread = 0;
        this.unreadByChat = {};
      },
      log: (message) => log(this.paths, message),
    };
  }

  private onAck(frame: AckFrame, socket?: WebSocket): void {
    const deviceId = (socket ? this.connections.get(socket)?.peer.deviceId : undefined) ?? "unknown";
    applyAck(this.receiptDeps(), frame, deviceId);
  }


  async markAllRead(): Promise<void> {
    const pending = this.messages.filter((m) => m.sender === "mobile" && m.status !== "read");
    this.unread = 0;
    this.unreadByChat = {};
    if (pending.length === 0) {
      this.publish("read");
      return;
    }
    for (const message of pending) {
      this.store.updateStatus(message.id, "read");
      const index = this.messages.findIndex((m) => m.id === message.id);
      if (index >= 0) this.messages[index] = { ...this.messages[index]!, status: "read" };
      this.send({ type: "ack", messageId: message.id, status: "read" });
    }
    this.publish("read");
  }

  markReadUpTo(seq: number): void {
    for (const message of this.messages) {
      if (message.sender === "mobile" && message.seq <= seq && message.status !== "read") {
        this.store.updateStatus(message.id, "read");
        const index = this.messages.findIndex((m) => m.id === message.id);
        if (index >= 0) this.messages[index] = { ...this.messages[index]!, status: "read" };
        this.send({ type: "ack", messageId: message.id, status: "read" });
      }
    }
    this.unread = 0;
    this.publish("read");
  }

  sendTyping(typing: boolean, chatId = this.activeChatId): void {
    // Multi-device sessions are tracked in connections; this.socket is only
    // the most recently attached socket and may have been unpaired meanwhile.
    if (this.connections.size === 0) return;
    this.send({ type: "typing", chatId, typing });
  }

  /** 刚删掉的消息留 10 秒，够点一次「撤销」 */
  private undoBuffer = new Map<string, { message: WhaleMessage; timer: ReturnType<typeof setTimeout>; deletedByDeviceId?: string }>();

  private rememberForUndo(message: WhaleMessage, deletedByDeviceId?: string): void {
    const existing = this.undoBuffer.get(message.id);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => this.undoBuffer.delete(message.id), 10_000);
    timer.unref?.();
    this.undoBuffer.set(message.id, { message, timer, deletedByDeviceId });
  }

  /** A paired phone may delete only messages authored by that exact device. */
  private canDeviceDeleteMessage(message: WhaleMessage, deviceId: string): boolean {
    // Host/AI messages remain deletable from a paired phone as in the existing
    // single-account chat model. Isolation applies between independently paired phones.
    if (message.sender !== "mobile") return true;
    if (message.senderId) return message.senderId === deviceId;
    // Legacy messages predate per-device sender IDs. They are attributable only
    // while exactly one device is paired; once multi-device, fail closed.
    const peers = this.store.listPeers();
    return peers.length === 1 && peers[0]?.deviceId === deviceId;
  }

  /** 编辑自己发的文字消息：改库、改内存、推给对端。 */
  editMessage(id: string, text: string, actorDeviceId?: string): WhaleMessage | null {
    const body = text.trim();
    if (!body) return null;
    const target = this.findMessage(id);
    // Desktop-local calls have no actorDeviceId. A paired phone may edit only
    // messages authored by that exact authenticated device.
    if (actorDeviceId !== undefined && (target?.sender !== "mobile" || target.senderId !== actorDeviceId)) return null;
    const payload = target?.payload;
    const kind = payload ? (payload as { type?: string }).type : undefined;
    if (payload && kind !== "text" && !(payload as { text?: string }).text) return null;
    const updated = this.store.updateText(id, body, (this.maxSeq = this.store.nextSeq()));
    if (!updated) return null;
    this.messages = this.messages.map((m) => (m.id === id ? updated : m));
    this.publish("message-edit", updated);
    this.send({ type: "msg", message: updated });
    // 旧译文作废；如果还开着自动翻译，按新文本重新翻
    this.cancelTranslationJobsForMessage(id);
    this.emitTranslation({ chatId: updated.chatId, messageId: id, status: "removed" });
    this.maybeAutoTranslate(updated);
    return updated;
  }

  /** 撤销删除：把消息写回库里，并让它重新出现在对端的消息流里。 */
  undoDelete(ids: string[], actorDeviceId?: string): { restored: number; denied?: boolean } {
    // A paired phone may undo only deletions initiated by that same authenticated device.
    // Desktop-local callers omit actorDeviceId and retain the existing local undo behavior.
    if (actorDeviceId !== undefined) {
      const denied = ids.some((id) => {
        const entry = this.undoBuffer.get(id);
        return entry !== undefined && entry.deletedByDeviceId !== actorDeviceId;
      });
      if (denied) return { restored: 0, denied: true };
    }
    const restored: string[] = [];
    const restoredMessages: WhaleMessage[] = [];
    for (const id of ids) {
      const entry = this.undoBuffer.get(id);
      if (!entry) continue;
      clearTimeout(entry.timer);
      this.undoBuffer.delete(id);
      // Give the restored message a fresh sequence so offline peers whose cursor
      // already passed the original sequence can receive it through incremental sync.
      const restoredMessage = { ...entry.message, seq: (this.maxSeq = this.store.nextSeq()) };
      this.store.restoreDeletedMessage(restoredMessage);
      restoredMessages.push(restoredMessage);
      restored.push(id);
    }
    if (restored.length > 0) {
      // Require a fresh deletion snapshot first; it carries the restoration fence
      // and prevents a peer with a stale checkpoint from sending through the gap.
      for (const [socket, connection] of this.connections) {
        connection.deletionSyncRequired = true;
        this.pushDeletionSnapshot(socket);
      }
      for (const message of restoredMessages) this.send({ type: "msg", message });
      this.messages = this.store.recent(500);
      this.publish("messages-restored", { ids: restored });
      void this.pushConversations();
    }
    return { restored: restored.length };
  }

  deleteMessage(id: string, actorDeviceId?: string, allowUndo = true): void {
    const target = this.messages.find((m) => m.id === id);
    this.store.deleteAndRecordDeletion(id);
    this.cancelTranslationJobsForMessage(id);
    this.emitTranslation({ chatId: target?.chatId ?? "", messageId: id, status: "removed" });
    if (target && allowUndo) this.rememberForUndo(target, actorDeviceId);
    this.messages = this.messages.filter((m) => m.id !== id);
    this.publish("message-delete", { id });
    // 就算本机已经没有这条（比如手机上还留着上次的副本），也要把 delete 帧发过去，
    // 不然手机端会一直挂着一条主机早就删掉的消息。
    for (const [socket, entry] of this.connections) {
      this.sendToSocket(socket, { type: "delete", messageId: id, chatId: target?.chatId ?? "" });
      entry.deletionSyncRequired = true;
      this.pushDeletionSnapshot(socket);
    }
    // 删完最后一条，会话列表里的预览也要跟着回退
    void this.pushConversations();
  }

  // ---------------- 对话翻译（#5） ----------------

  private findConversation(chatId: string): ConversationInfo | null {
    return this.conversations.find((item) => item.id === chatId) ?? this.store.conversations().find((item) => item.id === chatId) ?? null;
  }

  private findMessage(messageId: string): WhaleMessage | null {
    return this.messages.find((item) => item.id === messageId) ?? this.store.messageById(messageId);
  }

  private translationRecord(row: TranslationRow): TranslationRecord {
    return {
      messageId: row.messageId,
      chatId: row.chatId,
      lang: row.lang,
      text: row.text,
      sourceLang: row.sourceLang,
      createdAt: row.createdAt,
    };
  }

  private emitTranslation(data: {
    chatId: string;
    messageId: string;
    status: "pending" | "ready" | "error" | "removed";
    lang?: string;
    text?: string;
    sourceLang?: string;
    error?: string;
    createdAt?: number;
  }): void {
    this.publish("translation", data);
    try {
      this.send({ type: "translation", ...data });
    } catch {
      // 手机没连就算了；UI 走 SSE
    }
  }

  /** 读取当前有效的译文（按当前会话语言/消息方向重新过滤；旧语言版本的缓存不返回）。 */
  translationsForChat(chatId?: string): TranslationRecord[] {
    const chats = chatId
      ? [this.findConversation(chatId)].filter((item): item is ConversationInfo => !!item)
      : this.conversations.map((item) => item);
    const out: TranslationRecord[] = [];
    for (const chat of chats) {
      if (chat.kind !== "ai") continue;
      for (const row of this.store.translationsForChat(chat.id)) {
        const message = this.findMessage(row.messageId);
        if (!message) continue;
        if (translationTargetFor(message, chat) !== row.lang) continue;
        out.push(this.translationRecord(row));
      }
    }
    out.sort((a, b) => a.createdAt - b.createdAt);
    return out;
  }

  private hasPendingTranslation(messageId: string): boolean {
    for (const job of this.translationJobs.values()) if (job.messageId === messageId) return true;
    return false;
  }

  private createTranslationJob(message: WhaleMessage, chat: ConversationInfo, targetLang: string, auto: boolean): void {
    const payload = message.payload as { type?: string; text?: string };
    const text = String(payload.text ?? "").trim();
    const jobId = "tr_" + Date.now().toString(36) + "_" + randomToken(4);
    const timer = setTimeout(() => this.failTranslationJob(jobId, "翻译超时，请稍后重试"), this.translationTimeoutMs);
    timer.unref?.();
    const provider = this.translationProvider;
    const sourceLang = targetLang === "zh" ? normalizeConversationLanguage(chat.language) : "zh";
    this.translationJobs.set(jobId, {
      jobId,
      messageId: message.id,
      chatId: chat.id,
      targetLang,
      text,
      auto,
      provider,
      sourceLang,
      timer,
    });
    if (provider === "deepseek") {
      // 直连 DeepSeek：不经过插件、不发给插件事件流；先标 pending，再排队请求
      this.emitTranslation({ chatId: chat.id, messageId: message.id, status: "pending", lang: targetLang });
      this.deepseekQueue.push(jobId);
      void this.drainDeepSeekQueue();
      return;
    }
    // 给插件：只带原文与目标语言，不带聊天上下文；绝不会进入聊天 session
    this.publish("translate", {
      jobId,
      messageId: message.id,
      chatId: chat.id,
      text,
      targetLang,
      sourceLang: "auto",
    });
    this.emitTranslation({ chatId: chat.id, messageId: message.id, status: "pending", lang: targetLang });
  }

  private abortDeepSeekJob(jobId: string): void {
    const abort = this.deepseekAborts.get(jobId);
    if (!abort) return;
    this.deepseekAborts.delete(jobId);
    try {
      abort.abort();
    } catch {
      // 已经结束
    }
  }

  /** DeepSeek 直连队列：最多 2 个并发；超时/取消的任务出队时自动跳过。 */
  private async drainDeepSeekQueue(): Promise<void> {
    while (this.deepseekRunning < 2 && this.deepseekQueue.length > 0) {
      const jobId = this.deepseekQueue.shift()!;
      const job = this.translationJobs.get(jobId);
      if (!job || job.provider !== "deepseek") continue;
      this.deepseekRunning += 1;
      void this.runDeepSeekJob(job)
        .catch((error) => log(this.paths, "DeepSeek 翻译异常：" + String(error)))
        .finally(() => {
          this.deepseekRunning -= 1;
          void this.drainDeepSeekQueue();
        });
    }
  }

  /** 真正调用 DeepSeek：只发待译文本 + 目标语言；结果回到统一落库/事件路径。 */
  private async runDeepSeekJob(job: TranslationJob): Promise<void> {
    const config = this.deepseekConfig();
    if (!config.apiKey) {
      this.finishTranslationJob(job.jobId, { ok: false, error: "未配置 DeepSeek API 密钥，请在设置里填写" });
      return;
    }
    const controller = new AbortController();
    this.deepseekAborts.set(job.jobId, controller);
    try {
      const result = await deepseekChat(buildDeepSeekTranslationMessages(job.text, job.targetLang), {
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
        model: config.model,
        ...(this.deepseekFetch ? { fetchImpl: this.deepseekFetch } : {}),
        signal: controller.signal,
        timeoutMs: Math.min(25000, Math.max(1000, this.translationTimeoutMs - 500)),
      });
      const text = cleanDeepSeekTranslation(result.text);
      if (!text) {
        this.finishTranslationJob(job.jobId, { ok: false, error: "DeepSeek 没有返回译文" });
        return;
      }
      this.finishTranslationJob(job.jobId, { ok: true, text, sourceLang: job.sourceLang });
    } catch (error) {
      // 已超时 / 已取消（任务已被移除）：不再重复报错
      if (!this.translationJobs.has(job.jobId)) return;
      this.finishTranslationJob(job.jobId, { ok: false, error: error instanceof Error ? error.message : "DeepSeek 翻译失败" });
    } finally {
      this.deepseekAborts.delete(job.jobId);
    }
  }

  private failTranslationJob(jobId: string, error: string): void {
    const job = this.translationJobs.get(jobId);
    if (!job) return;
    clearTimeout(job.timer);
    this.translationJobs.delete(jobId);
    this.abortDeepSeekJob(jobId);
    this.emitTranslation({
      chatId: job.chatId,
      messageId: job.messageId,
      status: "error",
      lang: job.targetLang,
      error: error || "翻译失败",
    });
  }

  private cancelTranslationJobsForMessage(messageId: string): void {
    for (const [jobId, job] of [...this.translationJobs]) {
      if (job.messageId !== messageId) continue;
      clearTimeout(job.timer);
      this.translationJobs.delete(jobId);
      this.abortDeepSeekJob(jobId);
    }
  }

  private cancelTranslationJobsForChat(chatId: string): void {
    for (const [jobId, job] of [...this.translationJobs]) {
      if (job.chatId !== chatId) continue;
      clearTimeout(job.timer);
      this.translationJobs.delete(jobId);
      this.abortDeepSeekJob(jobId);
    }
  }

  private shutdownTranslations(): void {
    for (const job of this.translationJobs.values()) clearTimeout(job.timer);
    this.translationJobs.clear();
    for (const abort of this.deepseekAborts.values()) {
      try {
        abort.abort();
      } catch {
        // 已经结束
      }
    }
    this.deepseekAborts.clear();
    this.deepseekQueue.length = 0;
  }

  /** 手动翻译（POST /translate）。返回已缓存译文或已排队；无需翻译返回 skipped。 */
  requestTranslation(
    messageIdRaw: unknown,
    options: { force?: boolean } = {},
  ): { ok: true; pending?: boolean; skipped?: boolean; translation?: TranslationRecord } {
    const messageId = typeof messageIdRaw === "string" ? messageIdRaw.trim() : "";
    if (!messageId) throw new TranslationError("缺少 messageId");
    const message = this.findMessage(messageId);
    if (!message) throw new TranslationError("消息不存在", 404);
    const chat = this.findConversation(message.chatId);
    if (!chat || chat.kind !== "ai") throw new TranslationError("只有 AI 对话支持翻译");
    if (normalizeConversationLanguage(chat.language) === "zh") throw new TranslationError("当前对话没有设置外语");
    const payload = message.payload as { type?: string; text?: string };
    if (payload.type !== "text") throw new TranslationError("只有文字消息能翻译");
    const text = String(payload.text ?? "").trim();
    if (!text) throw new TranslationError("这条消息没有可翻译的文字");
    if (text.length > TRANSLATION_MAX_CHARS) throw new TranslationError("消息太长，暂不翻译");
    const target = translationTargetFor(message, chat);
    if (!target) return { ok: true, skipped: true };
    if (!options.force) {
      const cached = this.store.translationFor(message.id, target);
      if (cached) return { ok: true, translation: this.translationRecord(cached) };
    }
    if (this.hasPendingTranslation(message.id)) return { ok: true, pending: true };
    if (this.translationProvider === "deepseek") {
      if (!this.deepseekKeyIsBoundTo(normalizeDeepSeekBaseUrl(this.prefs.translationDeepseekBaseUrl))) {
        throw new TranslationError("请重新输入 DeepSeek API 密钥并确认接口地址", 503);
      }
    } else if (!this.pluginOnline) {
      throw new TranslationError("翻译需要 DSH 插件在线", 503);
    }
    this.createTranslationJob(message, chat, target, false);
    return { ok: true, pending: true };
  }

  /** 新消息产生后按规则自动排翻译任务；翻译来源未就绪（插件离线 / 未配 DeepSeek 密钥）时静默跳过。 */
  private maybeAutoTranslate(message: WhaleMessage): void {
    const chat = this.findConversation(message.chatId);
    if (!chat || !autoTranslationEnabled(chat)) return;
    if (this.translationProvider === "deepseek") {
      if (!this.deepseekKeyIsBoundTo(normalizeDeepSeekBaseUrl(this.prefs.translationDeepseekBaseUrl))) return;
    } else if (!this.pluginOnline) {
      return;
    }
    const target = translationTargetFor(message, chat);
    if (!target) return;
    if (this.store.translationFor(message.id, target)) return;
    if (this.hasPendingTranslation(message.id)) return;
    this.createTranslationJob(message, chat, target, true);
  }

  /** 插件回报翻译结果（POST /translate/result）。只接受插件桥接任务；过期/未知/直连任务安全忽略。 */
  handleTranslationResult(raw: Record<string, unknown>): { ok: true; accepted: boolean } {
    const jobId = typeof raw.jobId === "string" ? raw.jobId.trim() : "";
    const job = this.translationJobs.get(jobId);
    if (!job) return { ok: true, accepted: false };
    if (job.provider !== "dsh") return { ok: true, accepted: false };
    return this.finishTranslationJob(jobId, raw);
  }

  /** 结束一个翻译任务（DSH 插件回报与 DeepSeek 直连共用）：校验目标仍有效，存译文并发事件。 */
  private finishTranslationJob(jobId: string, raw: Record<string, unknown>): { ok: true; accepted: boolean } {
    const job = this.translationJobs.get(jobId);
    if (!job) return { ok: true, accepted: false };
    clearTimeout(job.timer);
    this.translationJobs.delete(jobId);
    this.abortDeepSeekJob(jobId);
    const message = this.findMessage(job.messageId);
    const chat = this.findConversation(job.chatId);
    const targetNow = message && chat ? translationTargetFor(message, chat) : null;
    if (!message || !chat || targetNow !== job.targetLang) return { ok: true, accepted: false };
    if (raw.ok !== true) {
      const error = typeof raw.error === "string" && raw.error.trim() ? raw.error.trim().slice(0, 200) : "翻译失败";
      this.emitTranslation({ chatId: job.chatId, messageId: job.messageId, status: "error", lang: job.targetLang, error });
      return { ok: true, accepted: true };
    }
    const text = typeof raw.text === "string" ? raw.text.trim().slice(0, 12000) : "";
    if (!text) {
      this.emitTranslation({ chatId: job.chatId, messageId: job.messageId, status: "error", lang: job.targetLang, error: "翻译结果为空" });
      return { ok: true, accepted: true };
    }
    const sourceLang = typeof raw.sourceLang === "string" ? raw.sourceLang.trim().slice(0, 16) : "";
    const row: TranslationRow = {
      messageId: job.messageId,
      chatId: job.chatId,
      lang: job.targetLang,
      text,
      sourceLang,
      createdAt: Date.now(),
    };
    this.store.saveTranslation(row);
    this.emitTranslation({
      chatId: row.chatId,
      messageId: row.messageId,
      status: "ready",
      lang: row.lang,
      text: row.text,
      sourceLang: row.sourceLang,
      createdAt: row.createdAt,
    });
    return { ok: true, accepted: true };
  }

  /** 测试/诊断用：当前等待结果的翻译任务数（插件桥接 + DeepSeek 直连）。 */
  get pendingTranslationCount(): number {
    return this.translationJobs.size;
  }

  search(query: string): WhaleMessage[] {
    if (!query.trim()) return [];
    return this.store.search(query.trim());
  }

  // ---------------- 会话 ----------------

  /** 新建会话：群聊已经删掉了，现在只会建 AI 会话。 */
  async createConversation(title: string, role: string, extra: ConversationExtra = {}): Promise<ConversationInfo> {
    const info: ConversationInfo = {
      id: "ai:" + randomToken(4),
      title: title.trim() || "AI 会话",
      kind: "ai",
      role: role.trim(),
      updatedAt: Date.now(),
      members: [],
      announce: "",
      persona: cleanConversationPersona(extra.persona),
      language: normalizeConversationLanguage(extra.language),
      relationship: cleanConversationRelationship(extra.relationship),
      avatarMediaId: cleanConversationAvatar(extra.avatarMediaId),
      autoTranslate: extra.autoTranslate !== false,
    };
    this.store.saveConversation(info);
    this.conversations.push(info);
    this.publish("conversations");
    await this.pushConversations();
    return info;
  }

  async deleteConversation(id: string): Promise<void> {
    // 电脑 ↔ 手机这条对话是主对话，默认不允许删；只有 AI 会话能删
    if (!id.startsWith("ai:")) return;
    // Conversation rows, translations and every message tombstone commit atomically.
    const messageIds = this.store.deleteConversationAndRecordDeletions(id);
    this.cancelTranslationJobsForChat(id);
    for (const messageId of messageIds) {
      const pendingUndo = this.undoBuffer.get(messageId);
      if (pendingUndo) clearTimeout(pendingUndo.timer);
      this.undoBuffer.delete(messageId);
      this.emitTranslation({ chatId: id, messageId, status: "removed" });
      this.publish("message-delete", { id: messageId });
    }
    this.messages = this.messages.filter((message) => message.chatId !== id);
    if (this.activeChatId === id) this.activeChatId = "chat";
    for (const [socket, entry] of this.connections) {
      for (const messageId of messageIds) {
        this.sendToSocket(socket, { type: "delete", messageId, chatId: id });
      }
      if (messageIds.length > 0) {
        entry.deletionSyncRequired = true;
        this.pushDeletionSnapshot(socket);
      }
    }
    this.conversations = this.conversations.filter((conversation) => conversation.id !== id);
    this.publish("conversations");
    await this.pushConversations();
  }

  updateConversation(
    id: string,
    patch: {
      title?: string;
      role?: string;
      members?: string[];
      announce?: string;
      /** 本对话的拟人行为覆盖：传 {} 就是恢复跟随全局 */
      behavior?: Record<string, number>;
      /** 本对话的语音覆盖：传 {} 就是恢复跟随插件配置 */
      voice?: Record<string, unknown>;
      persona?: string;
      language?: string;
      relationship?: string;
      avatarMediaId?: string;
      autoTranslate?: boolean;
    },
  ): ConversationInfo | null {
    const index = this.conversations.findIndex((c) => c.id === id);
    if (index < 0) return null;
    const current = this.conversations[index]!;
    const previousLanguage = normalizeConversationLanguage(current.language);
    const next: ConversationInfo = {
      ...current,
      title: patch.title !== undefined ? patch.title : current.title,
      role: patch.role !== undefined ? patch.role : current.role,
      announce: patch.announce !== undefined ? patch.announce : (current as { announce?: string }).announce ?? "",
      members: patch.members !== undefined ? patch.members : current.members ?? [],
      behavior: patch.behavior !== undefined ? normalizeConversationBehavior(patch.behavior) : current.behavior,
      voice: patch.voice !== undefined ? normalizeConversationVoice(patch.voice) : current.voice,
      persona: patch.persona !== undefined ? cleanConversationPersona(patch.persona) : (current.persona ?? ""),
      language: patch.language !== undefined ? normalizeConversationLanguage(patch.language) : previousLanguage,
      relationship:
        patch.relationship !== undefined
          ? cleanConversationRelationship(patch.relationship)
          : (current.relationship ?? ""),
      avatarMediaId:
        patch.avatarMediaId !== undefined
          ? cleanConversationAvatar(patch.avatarMediaId)
          : (current.avatarMediaId ?? ""),
      autoTranslate:
        patch.autoTranslate !== undefined ? patch.autoTranslate !== false : current.autoTranslate !== false,
    };
    if (next.behavior && !Object.keys(next.behavior).length) delete next.behavior;
    if (next.voice && !Object.keys(next.voice).length) delete next.voice;
    this.store.saveConversation(next);
    this.conversations[index] = next;
    this.publish("conversations");
    if (next.language !== previousLanguage) this.cancelTranslationJobsForChat(id);
    return next;
  }

  // ---------------- 媒体授权 ----------------

  private authorizeMedia(headers: IncomingMessage["headers"], query?: string): boolean {
    if (this.mediaTokens.size === 0) this.refreshMediaTokens();
    const auth = headers["authorization"];
    const bearer = typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7) : null;
    // 手机端播视频时把 token 放在 query 里
    const candidate = bearer ?? query ?? null;
    if (!candidate) {
      this.noteMediaReject("没有带 token");
      return false;
    }
    if (matchesMediaToken(candidate, this.mediaTokens)) return true;
    this.noteMediaReject("token 不属于任何已配对设备");
    return false;
  }

  /** 媒体鉴权失败只记一条，避免刷屏；下次“图/语音发不出去”能从日志看出来。 */
  private lastMediaReject = 0;
  private noteMediaReject(reason: string): void {
    const now = Date.now();
    if (now - this.lastMediaReject < 5000) return;
    this.lastMediaReject = now;
    log(this.paths, "媒体鉴权被拒：" + reason + "（已配对设备 " + this.store.listPeers().length + " 台）");
  }

  /** DSH 插件接入 / 断开。 */
  attachPlugin(name: string): void {
    this.pluginClients += 1;
    this.pluginOnline = true;
    this.pluginName = name || "dsh-whale-chat";
    log(this.paths, "DSH 插件已接入：" + this.pluginName);
    this.publish("status");
  }

  detachPlugin(): void {
    this.pluginClients = Math.max(0, this.pluginClients - 1);
    if (this.pluginClients === 0) {
      this.pluginOnline = false;
      log(this.paths, "DSH 插件已断开");
      this.publish("status");
    }
  }

  authorizeMediaRequest(request: IncomingMessage): boolean {
    const url = new URL(request.url ?? "/", "http://localhost");
    // Query credentials are unavoidable for native video playback, but must
    // never authorize uploads or control endpoints. Keep them read-only and
    // scoped to one content-addressed media resource. Reject duplicate or
    // unrelated query parameters so credentials cannot be smuggled ambiguously.
    const isMediaRead =
      request.method === "GET" &&
      /^\/media\/[a-f0-9]{64}$/.test(url.pathname);
    const queryEntries = [...url.searchParams.entries()];
    const queryTokens = url.searchParams.getAll("token");
    // Ordinary header-authenticated requests may carry their functional
    // parameters (for example upload name/mime). Only apply the strict
    // single-token rule when a URL credential is actually present.
    if (queryTokens.length === 0) return this.authorizeMedia(request.headers);
    if (
      !isMediaRead ||
      queryEntries.length !== 1 ||
      queryTokens.length !== 1 ||
      !queryTokens[0]
    ) return false;
    return this.authorizeMedia(request.headers, queryTokens[0]);
  }

  // ---------------- 状态快照 ----------------

  health(): Record<string, unknown> {
    return {
      ok: this.state === "running",
      device: this.deviceName,
      cursor: this.maxSeq,
      phoneOnline: this.phoneOnline,
      peer: this.peer?.name ?? null,
      protocol: 1,
      // AI 现在只走 DSH 插件（插件跑在 DSH 进程里），主机不再拉起任何桥
      aiMode: "dsh-plugin",
      pluginOnline: this.pluginOnline,
      pluginName: this.pluginName,
      uiOnline: this.uiOnline,
      lanIp: this.lanIp,
      wsPort: this.wsPort,
      mediaPort: this.mediaPort,
      apiPort: this.apiPort,
      dataDir: this.paths.root,
      appVersion: this.backup?.appVersion ?? currentAppVersion(),
      // 数据安全：自检结果 + 最近一次备份，设置页会显示
      db: this.dataHealth(),
      // 最近一次完整恢复（启动时应用）：设置页显示旧数据保留位置
      restore: this.lastRestore
        ? {
            appliedAt: this.lastRestore.appliedAt,
            previousDir: this.lastRestore.previousDir,
            backupCreatedAt: this.lastRestore.backupCreatedAt ?? null,
            backupAppVersion: this.lastRestore.backupAppVersion ?? null,
          }
        : null,
    };
  }

  snapshot(): Record<string, unknown> {
    return {
      tasks: this.tasksSnapshot(),
      health: this.health(),
      conversations: this.sortedConversations(),
      messages: this.messages.map(messageToJson),
      unread: this.unread,
      unreadByChat: this.unreadByChat,
      typing: this.peerTyping,
      pairing: this.pairing
        ? {
            code: this.pairingCode,
            expiresAt: this.pairing.expiresAt,
            host: this.pairing.hostAddress,
            port: this.pairing.port,
          }
        : null,
      prefs: this.prefsJson(),
      deco: {
        enabled: this.decoEnabled,
        self: this.decorationDoc("pc"),
        peer: this.decorationDoc(this.peer?.deviceId ?? "mobile"),
      },
    };
  }

  /** 长任务进度（翻唱 / 分离 / 换声…）：界面在输入框上面显示一个进度条。 */
  private readonly tasks = new Map<string, HostTask>();

  /** 插件上报进度：同一个 id 反复调用就是更新。 */
  setTask(input: Partial<HostTask> & { id: string; chatId: string }): HostTask {
    const now = Date.now();
    const prev = this.tasks.get(input.id);
    const task: HostTask = {
      id: input.id,
      chatId: input.chatId,
      kind: input.kind ?? prev?.kind ?? "task",
      stage: input.stage ?? prev?.stage ?? "running",
      label: input.label ?? prev?.label ?? "处理中",
      percent: clampPercent(input.percent ?? prev?.percent ?? -1),
      status: input.status ?? prev?.status ?? "running",
      note: input.note ?? prev?.note,
      // 插件可能比界面先知道开始时间（翻唱跑了好一会儿界面才刷新）
      startedAt: prev?.startedAt ?? (Number(input.startedAt) > 0 ? Number(input.startedAt) : now),
      updatedAt: now,
    };
    this.tasks.set(task.id, task);
    this.publish("task", { task: this.taskJson(task) });
    if (task.status !== "running") {
      // 收尾的任务留 8 秒，让界面能看到「完成」，然后自己消失
      const doneAt = now;
      const timer = setTimeout(() => {
        const current = this.tasks.get(task.id);
        if (!current || current.updatedAt !== doneAt) return;
        this.tasks.delete(task.id);
        this.publish("task", { removed: task.id });
      }, 8000);
      timer.unref?.();
    }
    return task;
  }

  /** 插件收掉一个临时任务（例如 AI 正在想 / 正在配音的状态），界面立即移除。 */
  removeTask(id: string): boolean {
    if (!this.tasks.delete(id)) return false;
    this.publish("task", { removed: id });
    return true;
  }

  tasksSnapshot(): Array<ReturnType<HostService["taskJson"]>> {
    const now = Date.now();
    for (const [id, task] of this.tasks) {
      // 10 分钟没更新的当场作废，别留一条卡住的进度条
      if (now - task.updatedAt > 10 * 60 * 1000) this.tasks.delete(id);
    }
    return [...this.tasks.values()].sort((a, b) => a.startedAt - b.startedAt).map((task) => this.taskJson(task));
  }

  private taskJson(task: HostTask): Record<string, unknown> {
    return {
      id: task.id,
      chatId: task.chatId,
      kind: task.kind,
      stage: task.stage,
      label: task.label,
      percent: task.percent,
      status: task.status,
      ...(task.note ? { note: task.note } : {}),
      startedAt: task.startedAt,
      updatedAt: task.updatedAt,
    };
  }

  private publish(type: string, data?: unknown): void {
    let payload = type === "message" && data ? messageToJson(data as WhaleMessage) : data;
    if (payload === undefined) {
      switch (type) {
        case "status":
          payload = this.health();
          break;
        case "typing":
          payload = { typing: this.peerTyping };
          break;
        case "pairing":
          payload = {
            pairing: this.pairing
              ? { code: this.pairingCode, expiresAt: this.pairing.expiresAt, host: this.pairing.hostAddress }
              : null,
          };
          break;
        case "peer":
          payload = { peer: this.peer, phoneOnline: this.phoneOnline };
          break;
        case "conversations":
          payload = { conversations: this.sortedConversations() };
          break;
        default:
          payload = undefined;
      }
    }
    this.emit("event", { type, data: payload });
  }
}

/** 本机局域网 IPv4（用于二维码里给手机连的地址）。 */
export function lanAddress(): string | null {
  const interfaces = networkInterfaces();
  const candidates: { name: string; address: string }[] = [];
  for (const [name, list] of Object.entries(interfaces)) {
    for (const item of list ?? []) {
      if (item.family === "IPv4" && !item.internal) candidates.push({ name, address: item.address });
    }
  }
  const preferred = candidates.find((c) => /wi-?fi|wlan|以太网|ethernet/i.test(c.name));
  return (preferred ?? candidates[0])?.address ?? null;
}

/** 长任务进度条（翻唱这类几分钟起步的活）。 */
export interface HostTask {
  id: string;
  chatId: string;
  kind: string;
  stage: string;
  label: string;
  /** 0~100；-1 表示进度不确定（只显示动效） */
  percent: number;
  status: "running" | "done" | "failed";
  note?: string;
  startedAt: number;
  updatedAt: number;
}

function clampPercent(value: number): number {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return -1;
  return Math.min(100, Math.round(number));
}


/** 本对话的拟人行为：只认这几个键，值夹到合理范围。 */
const CONVERSATION_BEHAVIOR_RANGES: Record<string, [number, number]> = {
  ignoreRate: [0, 0.2],
  observeMinMs: [0, 60000],
  observeMaxMs: [0, 120000],
  typoRate: [0, 0.1],
  recallRate: [0, 0.1],
  maxChars: [8, 120],
  maxBubbles: [1, 6],
  gapMinMs: [200, 10000],
  gapMaxMs: [200, 20000],
};

function normalizeConversationBehavior(raw: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    const range = CONVERSATION_BEHAVIOR_RANGES[key];
    if (!range) continue;
    const number = Number(value);
    if (!Number.isFinite(number)) continue;
    out[key] = Math.min(range[1], Math.max(range[0], number));
  }
  return out;
}

function normalizeConversationVoice(raw: Record<string, unknown>): { mode?: "rvc" | "gpt"; id?: string; coverId?: string } {
  const out: { mode?: "rvc" | "gpt"; id?: string; coverId?: string } = {};
  if (raw?.mode === "rvc" || raw?.mode === "gpt") out.mode = raw.mode;
  const id = typeof raw?.id === "string" ? raw.id.trim() : "";
  if (id) out.id = id.slice(0, 48);
  const coverId = typeof raw?.coverId === "string" ? raw.coverId.trim() : "";
  if (coverId) out.coverId = coverId.slice(0, 48);
  return out;
}
