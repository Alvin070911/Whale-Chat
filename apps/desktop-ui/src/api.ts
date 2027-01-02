import type {
  CalendarCreateInput,
  CalendarDayInfo,
  CalendarItem,
  CalendarScope,
  CalendarUpdateInput,
  ConversationInfo,
  DeepSeekStatus,
  Health,
  HolidayInfo,
  HostEvent,
  Payload,
  PersonaQuizAnswer,
  PersonaQuizMeta,
  PersonaQuizMode,
  PersonaQuizResult,
  Prefs,
  ReminderOpenPayload,
  SpaceMoment,
  SpaceNote,
  SpacePhoto,
  State,
  TranslationRecord,
  WhaleMessage,
} from "./types";

declare global {
  interface Window {
    whale?: {
      apiToken(): Promise<string>;
      info(): Promise<{ apiBase: string; version: string; platform: string; dataDir: string; dev: boolean }>;
      openFiles(): Promise<{ name: string; path: string; size: number; data: Uint8Array }[]>;
      readFile(filePath: string): Promise<Uint8Array>;
      readMedia(mediaId: string): Promise<Uint8Array>;
      saveFile(payload: { name: string; data: Uint8Array; filters?: { name: string; extensions: string[] }[] }): Promise<boolean>;
      backupSave(payload: { file: string; name: string }): Promise<{ ok: boolean; path?: string; bytes?: number; canceled?: boolean; reason?: string }>;
      backupPick(): Promise<{ ok: boolean; file?: string; originalName?: string; bytes?: number; canceled?: boolean; reason?: string }>;
      backupRestart(): Promise<{ ok: boolean; reason?: string }>;
      openFirewall(): Promise<{ ok: boolean; elevated?: boolean; reason?: string }>;
      openExternal(url: string): Promise<void>;
      ffmpegStatus(): Promise<{ installed: boolean; path: string }>;
      compressVideo(payload: { path: string; maxHeight?: number; crf?: number }): Promise<{
        ok: boolean;
        path?: string;
        reason?: string;
      }>;
      onVideoProgress(handler: (payload: { jobId?: string; timeMs?: number }) => void): () => void;
      dshPlugin(action: "status" | "install" | "remove"): Promise<{
        ok: boolean;
        status?: {
          installed: boolean;
          enabled: boolean;
          path: string;
          profile: string;
          /** 已安装副本是否落后于当前安装包内置插件（按文件指纹判断） */
          updateAvailable?: boolean;
          bundledVersion?: string;
          installedVersion?: string | null;
        };
        output?: string;
        reason?: string;
      }>;
      notify(payload: { title: string; body: string; chatId: string }): Promise<boolean>;
      onNotifyOpen(handler: (chatId: string) => void): () => void;
      /** 日历提醒：把窗口叫出来（最小化恢复 / 托盘显示 / 聚焦） */
      reminderPopup(payload: { title?: string; body?: string }): Promise<boolean>;
      /** 日历提醒：发一条静音 Windows 系统通知；点击后主进程发 reminder:open */
      reminderNotify(payload: { title: string; body: string; date?: string }): Promise<boolean>;
      /** 点击系统提醒通知后定位到日历/日期（返回取消监听函数） */
      onReminderOpen(handler: (payload: ReminderOpenPayload) => void): () => void;
      onTrayMuted(handler: (muted: boolean) => void): () => void;
      winMinimize(): Promise<void>;
      winToggleMaximize(): Promise<boolean>;
      winClose(): Promise<void>;
      reveal(target: string): Promise<void>;
      quit(): Promise<void>;
      setLoginItem(enabled: boolean): Promise<boolean>;
      loginItemState(): Promise<boolean>;
      checkUpdate(feedUrl: string): Promise<{
        ok: boolean;
        upToDate?: boolean;
        updated?: boolean;
        version?: string;
        reason?: string;
      }>;
      pathForFile(file: string): string;
      onHostState(handler: (payload: { running: boolean; code?: number }) => void): () => void;
    };
  }
}

let apiBase = "http://127.0.0.1:47802";
/** 主机生成的本机令牌，改状态的请求要带上。 */
let apiToken = "";
export function setApiToken(value: string) {
  apiToken = value;
}
let tokenPromise: Promise<void> | null = null;

/** 令牌没到位就先等一次，避免启动瞬间的 POST 被 401。 */
export function ensureToken(): Promise<void> {
  if (apiToken || !window.whale?.apiToken) return Promise.resolve();
  tokenPromise ??= window.whale
    .apiToken()
    .then((value) => {
      if (value) apiToken = value;
    })
    .catch(() => undefined);
  return tokenPromise;
}

export function tokenHeaders(): Record<string, string> {
  return apiToken ? { "x-whale-token": apiToken } : {};
}

export function setApiBase(base: string): void {
  apiBase = base;
}

export function getApiBase(): string {
  return apiBase;
}

/** 给绕过 request() 的裸 fetch 用：自动带上令牌。 */
export function fetchWithToken(url: string, init?: RequestInit): Promise<Response> {
  return ensureToken().then(() => fetch(url, {
    ...init,
    headers: { ...(init?.headers as Record<string, string> | undefined), ...tokenHeaders() },
  }));
}

async function request<T>(route: string, init?: RequestInit): Promise<T> {
  await ensureToken();
  const response = await fetchWithToken(apiBase + route, {
    ...init,
    headers: {
      ...tokenHeaders(),
      ...(init?.body && !(init.body instanceof Uint8Array) ? { "content-type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (!response.ok) {
    let detail = "";
    try {
      detail = (await response.json()).error ?? "";
    } catch {
      detail = await response.text();
    }
    throw new Error(detail || "请求失败 " + response.status);
  }
  return (await response.json()) as T;
}

export type BackupIncludes = {
  database: boolean;
  media: boolean;
  settings: boolean;
  deviceIdentity: boolean;
  apiKeys: boolean;
  calendarCache: boolean;
};

export type BackupCounts = {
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
};

export type BackupSummary = {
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
};

export type BackupCreateResult = {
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
};

export type BackupInspectResult = {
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
};

export type BackupPrepareResult = { ok: true; stagingId: string; summary: BackupSummary };

export type BackupStatus = {
  ok: true;
  busy: "create" | "prepare" | null;
  pending: boolean;
  staged: { id: string; summary: BackupSummary } | null;
  lastRestore: { appliedAt: number; previousDir: string; backupCreatedAt?: number; backupAppVersion?: string } | null;
  lastError: { at: number; message: string } | null;
  previous: string[];
  appVersion: string;
};

export const api = {
  state: () => request<State>("/state"),
  health: () => request<Health>("/health"),
  /** DeepSeek 官方服务状态：主机缓存；首次访问时才开始后台轮询，不等网络。 */
  deepseekStatus: () => request<DeepSeekStatus>("/deepseek-status"),
  /** 手动刷新 DeepSeek 官方服务状态（主机强制跳过 ETag；最长受主机请求超时约束）。 */
  refreshDeepseekStatus: () => request<DeepSeekStatus>("/deepseek-status/refresh", { method: "POST" }),
  history: (chatId: string, limit = 400) =>
    request<{ messages: WhaleMessage[] }>("/history?chatId=" + encodeURIComponent(chatId) + "&limit=" + limit),
  editMessage: (id: string, text: string) =>
    request<{ message: WhaleMessage }>("/messages/edit", {
      method: "POST",
      body: JSON.stringify({ id, text }),
    }),
  undoDelete: (ids: string[]) =>
    request<{ restored: number }>("/messages/undo-delete", {
      method: "POST",
      body: JSON.stringify({ ids }),
    }),
  batchDelete: (ids: string[]) =>
    request<{ removed: number }>("/messages/batch-delete", {
      method: "POST",
      body: JSON.stringify({ ids }),
    }),
  send: (text: string, chatId: string, replyTo?: string) =>
    request<{ message: WhaleMessage }>("/send", {
      method: "POST",
      body: JSON.stringify({ text, chatId, ...(replyTo ? { replyTo } : {}) }),
    }),
  reply: (chatId: string, text: string, reasoning?: string) =>
    request<{ message: WhaleMessage }>("/reply", {
      method: "POST",
      body: JSON.stringify({ chatId, text, reasoning }),
    }),
  read: (seq: number) => request("/read", { method: "POST", body: JSON.stringify({ seq }) }),
  typing: (typing: boolean) => request("/typing", { method: "POST", body: JSON.stringify({ typing }) }),
  /** 新建会话：群聊已经去掉，只会建 AI 会话。兼容旧的 (title, role) 两参数写法。 */
  createConversation: (
    input:
      | string
      | {
          title: string;
          role?: string;
          persona?: string;
          language?: string;
          relationship?: string;
          avatarMediaId?: string;
          autoTranslate?: boolean;
        },
    role = "",
  ) => {
    const body = typeof input === "string" ? { title: input, role } : { ...input };
    return request<{ conversation: ConversationInfo }>("/conversations", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },
  updateConversation: (
    id: string,
    patch: {
      title?: string;
      role?: string;
      announce?: string;
      members?: string[];
      behavior?: Record<string, number>;
      voice?: { mode?: "rvc" | "gpt"; id?: string; coverId?: string };
      persona?: string;
      language?: string;
      relationship?: string;
      avatarMediaId?: string;
      autoTranslate?: boolean;
    },
  ) =>
    request<{ conversation: ConversationInfo }>("/conversations", {
      method: "PATCH",
      body: JSON.stringify({ id, ...patch }),
    }),
  deleteConversation: (id: string) =>
    request("/conversations?id=" + encodeURIComponent(id), { method: "DELETE" }),
  deleteMessage: (id: string) =>
    request("/message/delete", { method: "POST", body: JSON.stringify({ id }) }),
  search: (query: string) =>
    request<{ messages: WhaleMessage[] }>("/search?q=" + encodeURIComponent(query)),
  upload: (bytes: Uint8Array, name: string, mime: string) =>
    fetchWithToken(apiBase + "/upload?name=" + encodeURIComponent(name) + "&mime=" + encodeURIComponent(mime), {
      method: "POST",
      body: bytes as unknown as BodyInit,
    }).then((response) => {
      if (!response.ok) throw new Error("上传失败 " + response.status);
      return response.json() as Promise<{ id: string; name: string; size: number; mime: string }>;
    }),
  removeSticker: (id: string) => request<{ ok: boolean }>("/stickers?id=" + encodeURIComponent(id), { method: "DELETE" }),
  addSticker: (name: string, mediaId: string) =>
    request<{ sticker: { id: string; name: string; mediaId: string } }>("/stickers", {
      method: "POST",
      body: JSON.stringify({ name, mediaId }),
    }),
  stickers: () =>
    request<{ stickers: { id: string; name: string; mediaId: string }[] }>("/stickers").then((data) => data.stickers ?? []),
  /** 日记：两个人各写各的，可带图片/表情包/文件。 */
  diaries: (limit = 200) =>
    request<{ diaries: DiaryEntry[] }>("/diaries?limit=" + limit).then((data) => data.diaries ?? []),
  /** 日记：只取某个日期区间（日历月历/选中日用）。 */
  diariesRange: (from: string, to: string) =>
    request<{ diaries: DiaryEntry[] }>(
      "/diaries?from=" + encodeURIComponent(from) + "&to=" + encodeURIComponent(to),
    ).then((data) => data.diaries ?? []),
  // ---- 日历 / 任务 / 提醒 ----
  calendar: (from: string, to: string) =>
    request<{ items: CalendarItem[]; undated: CalendarItem[]; days?: CalendarDayInfo[] }>(
      "/calendar?from=" + encodeURIComponent(from) + "&to=" + encodeURIComponent(to),
    ).then((data) => ({ items: data.items ?? [], undated: data.undated ?? [], days: data.days ?? [] })),
  holidayStatus: () => request<HolidayInfo>("/calendar/holiday-status"),
  refreshHolidays: () => request<HolidayInfo>("/calendar/holiday-refresh", { method: "POST" }),
  createCalendarItem: (input: CalendarCreateInput) =>
    request<{ ok: boolean; item: CalendarItem; created: number }>("/calendar", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateCalendarItem: (input: CalendarUpdateInput) =>
    request<{ ok: boolean; item: CalendarItem; updated: number }>("/calendar", {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  completeCalendarItem: (id: string, done = true) =>
    request<{ ok: boolean; item: CalendarItem }>("/calendar/complete", {
      method: "POST",
      body: JSON.stringify({ id, done }),
    }),
  snoozeCalendarItem: (id: string, minutes: number) =>
    request<{ ok: boolean; item: CalendarItem }>("/calendar/snooze", {
      method: "POST",
      body: JSON.stringify({ id, minutes }),
    }),
  deleteCalendarItem: (id: string, scope: CalendarScope = "single") =>
    request<{ ok: boolean; removed: number }>(
      "/calendar?id=" + encodeURIComponent(id) + "&scope=" + encodeURIComponent(scope),
      { method: "DELETE" },
    ),
  // ---- 人格选择题（新参考 + 新题库；生成是主机确定性拼装，不调模型） ----
  personaQuiz: () => request<PersonaQuizMeta>("/persona/quiz"),
  generatePersona: (input: {
    mode: PersonaQuizMode;
    name: string;
    answers: Record<string, PersonaQuizAnswer>;
  }) =>
    request<PersonaQuizResult>("/persona/quiz", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  // ---- 对话翻译（译文由主机管理；这里读缓存/手动触发） ----
  translations: (chatId?: string) =>
    request<{ translations: TranslationRecord[] }>(
      "/translations" + (chatId ? "?chatId=" + encodeURIComponent(chatId) : ""),
    ),
  translateMessage: (messageId: string, force = false) =>
    request<{
      ok: boolean;
      pending?: boolean;
      skipped?: boolean;
      translation?: TranslationRecord;
    }>("/translate", {
      method: "POST",
      body: JSON.stringify({ messageId, ...(force ? { force: true } : {}) }),
    }),
  /** 翻译来源：测试 DeepSeek 密钥 / 接口地址 / 模型（未保存的密钥可直接测试，主机不回显密钥） */
  testDeepSeek: (input: { apiKey?: string; baseUrl?: string; model?: string }) =>
    request<{ ok: true; model: string; latencyMs: number }>("/translate/test", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  addDiary: (entry: {
    text: string;
    date?: string;
    /** 当天心情：一个短词（开心/平静/累…），空 = 没记 */
    mood?: string;
    media?: DiaryMedia[];
    author?: "pc" | "dsh";
  }) =>
    request<{ diary: DiaryEntry }>("/diaries", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...entry, author: entry.author ?? "pc" }),
    }).then((data) => data.diary),
  removeDiary: (id: string) =>
    request<{ ok: boolean }>("/diaries?id=" + encodeURIComponent(id), { method: "DELETE" }),
  /** 本机声音插件（dsh-voice-studio）里实际有的音色；模型不上传，读不到就是空列表 */
  voiceOptions: () =>
    request<{
      voices: { id: string; engine: "rvc" | "gpt"; name: string; available: boolean }[];
      defaults?: { rvc?: string | null; gpt?: string | null };
      updatedAt?: number;
      pluginOnline?: boolean;
    }>("/voice-options"),
  storageStats: () => request<{
    mediaCount: number;
    mediaBytes: number;
    dirBytes: number;
    dbBytes: number;
    orphanCount: number;
    orphanBytes: number;
  }>("/storage"),
  cleanStorage: () => request<{ ok: boolean; removed: number; freedBytes: number }>("/storage", { method: "POST" }),
  sendMedia: (payload: Record<string, unknown>) =>
    request<{ message: WhaleMessage }>("/send-media", { method: "POST", body: JSON.stringify(payload) }),
  pairBegin: () =>
    request<{ code: string; token: string; host: string; port: number; expiresAt: number }>("/pair/begin", {
      method: "POST",
    }),
  pairCancel: () => request("/pair/cancel", { method: "POST" }),
  patchConversation: (id: string, patch: { title?: string; role?: string; members?: string[] }) =>
    request<{ conversation: ConversationInfo }>("/conversations", {
      method: "PATCH",
      body: JSON.stringify({ id, ...patch }),
    }),
  logs: (tail = 200) => request<{ path: string; lines: string[] }>("/logs?tail=" + tail),
  devices: () => request<{ devices: { deviceId: string; name: string; pairedAt: number; online: boolean }[]; phoneOnline: boolean }>("/devices"),
  unpairDevice: (deviceId: string) =>
    request<{ ok: boolean }>("/unpair", { method: "POST", body: JSON.stringify({ deviceId }) }),
  unpair: () => request("/unpair", { method: "POST" }),
  prefs: () => request<{ prefs: Prefs }>("/prefs"),
  savePrefs: (patch: Prefs) =>
    request<{ prefs: Prefs }>("/prefs", { method: "PUT", body: JSON.stringify(patch) }),
  // ---- 空间 ----
  recordVisit: (visitor = "pc") =>
    request<{ visits: { visitor: string; at: number }[] }>("/space/visit", {
      method: "POST",
      body: JSON.stringify({ visitor }),
    }),
  moments: () => request<{ moments: SpaceMoment[] }>("/moments"),
  postMoment: (text: string, images: string[], author = "pc") =>
    request<{ moment: SpaceMoment }>("/moments", { method: "POST", body: JSON.stringify({ text, images, author }) }),
  deleteMoment: (id: string) => request(`/moments?id=${encodeURIComponent(id)}`, { method: "DELETE" }),
  deleteComment: (id: string) =>
    request<{ moments: SpaceMoment[] }>("/moments/comment/delete", {
      method: "POST",
      body: JSON.stringify({ id }),
    }),
  likeMoment: (id: string) =>
    request<{ liked: boolean; moments: SpaceMoment[] }>("/moments/like", {
      method: "POST",
      body: JSON.stringify({ id }),
    }),
  commentMoment: (id: string, text: string, author = "pc") =>
    request<{ moments: SpaceMoment[] }>("/moments/comment", {
      method: "POST",
      body: JSON.stringify({ id, text, author }),
    }),
  photos: (album = "") =>
    request<{ photos: SpacePhoto[] }>("/photos" + (album ? "?album=" + encodeURIComponent(album) : "")),
  addPhoto: (mediaId: string, caption = "", album = "默认") =>
    request<{ photo: SpacePhoto }>("/photos", { method: "POST", body: JSON.stringify({ mediaId, caption, album }) }),
  deletePhoto: (id: string) => request(`/photos?id=${encodeURIComponent(id)}`, { method: "DELETE" }),
  guestbook: () => request<{ notes: SpaceNote[] }>("/guestbook"),
  addGuestbook: (text: string, author = "pc", replyTo?: string) =>
    request<{ note: SpaceNote }>("/guestbook", {
      method: "POST",
      body: JSON.stringify({ text, author, ...(replyTo ? { replyTo } : {}) }),
    }),
  deleteGuestbook: (id: string) => request(`/guestbook?id=${encodeURIComponent(id)}`, { method: "DELETE" }),
  deco: () =>
    request<{
      enabled: boolean;
      catalog: import("./deco/model").DecoCatalog;
      selection: import("./deco/model").DecoSelection;
      self: unknown;
      peer: unknown;
      byUser: Record<string, unknown>;
      avatars: Record<string, string>;
      aiSelection: import("./deco/model").DecoSelection;
    }>("/deco"),
  setDeco: (selection: Partial<import("./deco/model").DecoSelection>, owner = "pc") =>
    request<{ ok: boolean; selection: import("./deco/model").DecoSelection }>(
      "/deco" + (owner === "pc" ? "" : "?owner=" + encodeURIComponent(owner)),
      { method: "POST", body: JSON.stringify(selection) },
    ),
  /** 自定义头像；mediaId 传空字符串表示恢复默认图标。 */
  setAvatar: (owner: string, mediaId: string) =>
    request<{ ok: boolean; avatars: Record<string, string> }>("/avatar", {
      method: "POST",
      body: JSON.stringify({ owner, mediaId }),
    }),
  // ---- 完整备份 / 恢复（单文件 .whalebackup；文件选择/保存由 Electron IPC 中转） ----
  backupStatus: () => request<BackupStatus>("/backup/status"),
  backupCreate: (options: { password?: string; includeDeviceIdentity?: boolean; includeApiKeys?: boolean }) =>
    request<BackupCreateResult>("/backup/create", { method: "POST", body: JSON.stringify(options) }),
  backupInspect: (file: string) =>
    request<BackupInspectResult>("/backup/inspect", { method: "POST", body: JSON.stringify({ file }) }),
  backupPrepare: (file: string, password?: string) =>
    request<BackupPrepareResult>("/backup/prepare", {
      method: "POST",
      body: JSON.stringify({ file, ...(password ? { password } : {}) }),
    }),
  backupConfirm: (stagingId: string) =>
    request<{ ok: true; restartRequired: true }>("/backup/confirm", {
      method: "POST",
      body: JSON.stringify({ stagingId }),
    }),
  backupCancel: (stagingId?: string) =>
    request<{ ok: true }>("/backup/cancel", {
      method: "POST",
      body: JSON.stringify(stagingId ? { stagingId } : {}),
    }),
  backupDiscard: (file: string) =>
    request<{ ok: true }>("/backup/discard", { method: "POST", body: JSON.stringify({ file }) }),
};

export type DiaryMedia = {
  mediaId: string;
  kind: "image" | "sticker" | "file" | "video";
  name?: string;
  size?: number;
};

export type DiaryEntry = {
  id: string;
  date: string;
  author: "dsh" | "pc" | string;
  text: string;
  /** 当天心情：一个短词（开心/平静/累…），空字符串 = 没记 */
  mood?: string;
  media: DiaryMedia[];
  createdAt: number;
};

export function mediaUrl(mediaId: string): string {
  return apiBase + "/media/" + mediaId;
}

/** 把 Electron IPC 的报错前缀去掉，留下可读原因（媒体不存在/过大等）。 */
function cleanBridgeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
}

/**
 * 导出用：读取本机媒体字节。
 * Electron 里走安全 IPC（主进程只读 64 位 hex id 对应的媒体库文件）；
 * 浏览器调试环境退回带令牌的 fetch（/media 故意不开放 CORS，生产不走这条）。
 */
export async function readMediaBytes(mediaId: string): Promise<Uint8Array> {
  const bridge = typeof window !== "undefined" ? window.whale : undefined;
  if (bridge?.readMedia) {
    try {
      const data = await bridge.readMedia(mediaId);
      if (data instanceof Uint8Array) return data;
      return new Uint8Array(data as ArrayBuffer);
    } catch (error) {
      throw new Error(cleanBridgeError(error));
    }
  }
  const response = await fetchWithToken(mediaUrl(mediaId));
  if (!response.ok) throw new Error("读取媒体失败（HTTP " + response.status + "）");
  return new Uint8Array(await response.arrayBuffer());
}

export interface HostExportConversation {
  id?: string;
  title?: string;
  kind?: string;
  messages?: unknown[];
}

/** 主机 /export 的消息字段兼容旧版（只有 payload/text）与新版（messageToJson 全字段）。 */
function exportMessageToMessage(raw: unknown, chatId: string, index: number): WhaleMessage | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const rawPayload = item.payload && typeof item.payload === "object" && !Array.isArray(item.payload)
    ? (item.payload as Record<string, unknown>)
    : {};
  const id = typeof item.id === "string" ? item.id : "";
  const ts = Number(item.ts);
  if (!id || !Number.isFinite(ts)) return null;
  const payload: Record<string, unknown> = { ...rawPayload };
  const kind = typeof item.type === "string" && item.type
    ? item.type
    : typeof payload.type === "string"
      ? payload.type
      : "text";
  if (typeof payload.type !== "string") payload.type = kind;
  if (typeof payload.text !== "string" && typeof item.text === "string") payload.text = item.text;
  const status = item.status === "sending" || item.status === "sent" || item.status === "delivered" || item.status === "read" || item.status === "failed"
    ? item.status
    : "sent";
  return {
    id,
    chatId: typeof item.chatId === "string" && item.chatId ? item.chatId : chatId,
    sender: typeof item.sender === "string" && item.sender ? item.sender : "pc",
    ts,
    seq: typeof item.seq === "number" && Number.isFinite(item.seq) ? item.seq : index + 1,
    ...(typeof item.replyTo === "string" && item.replyTo ? { replyTo: item.replyTo } : {}),
    status,
    ...(typeof item.senderId === "string" && item.senderId ? { senderId: item.senderId } : {}),
    ...(typeof item.editedAt === "number" && Number.isFinite(item.editedAt) ? { editedAt: item.editedAt } : {}),
    type: kind as WhaleMessage["type"],
    payload: payload as unknown as WhaleMessage["payload"],
  };
}

/**
 * 导出完整聊天历史：走 Host /export 全量接口（最多 100000 条），按当前会话过滤；
 * 不再只用界面内存里加载的 500 条。失败时抛出可读错误，由导出弹窗展示。
 */
export async function exportChatHistory(chatId: string): Promise<WhaleMessage[]> {
  const id = String(chatId ?? "").trim();
  if (!id) throw new Error("缺少会话 ID，无法读取完整聊天记录");
  await ensureToken();
  let response: Response;
  try {
    response = await fetchWithToken(apiBase + "/export?format=json&chatId=" + encodeURIComponent(id));
  } catch (error) {
    throw new Error("读取完整聊天记录失败：" + cleanBridgeError(error));
  }
  if (!response.ok) {
    let detail = "";
    try {
      detail = (await response.json()).error ?? "";
    } catch {
      detail = await response.text().catch(() => "");
    }
    throw new Error(detail || "读取完整聊天记录失败（HTTP " + response.status + "）");
  }
  let data: { conversations?: HostExportConversation[]; messages?: unknown[] };
  try {
    data = (await response.json()) as { conversations?: HostExportConversation[]; messages?: unknown[] };
  } catch {
    throw new Error("读取完整聊天记录失败：主机返回的 JSON 无法解析");
  }
  let raw: unknown[] = [];
  if (Array.isArray(data.conversations)) {
    const target = data.conversations.find((item) => item && typeof item === "object" && item.id === id);
    raw = Array.isArray(target?.messages) ? target.messages : [];
  } else if (Array.isArray(data.messages)) {
    raw = data.messages;
  }
  const messages: WhaleMessage[] = [];
  raw.forEach((item, index) => {
    const message = exportMessageToMessage(item, id, index);
    if (message) messages.push(message);
  });
  return messages;
}

export function subscribe(handler: (event: HostEvent) => void): () => void {
  let source: EventSource | null = null;
  let closed = false;
  // EventSource 不支持自定义请求头，因此等待本机令牌就绪后通过受限的 SSE 查询参数鉴权。
  void ensureToken().then(() => {
    if (closed) return;
    source = new EventSource(apiBase + "/events?token=" + encodeURIComponent(apiToken));
    source.onmessage = (message) => {
      try {
        handler(JSON.parse(message.data) as HostEvent);
      } catch {
        // 坏事件忽略
      }
    };
  });
  return () => {
    closed = true;
    source?.close();
  };
}

export function isPayloadType(value: string): value is Payload["type"] {
  return (
    ["text", "image", "video", "voice", "file", "sticker", "system", "call-offer", "call-answer", "call-ice"] as string[]
  ).includes(value);
}
