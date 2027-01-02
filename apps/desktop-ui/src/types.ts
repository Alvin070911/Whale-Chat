export type MessageType =
  | "text" | "image" | "video" | "voice" | "file" | "sticker"
  | "system" | "call-offer" | "call-answer" | "call-ice";

export type MessageStatus = "sending" | "sent" | "delivered" | "read" | "failed";

/** 链接卡片模板：由主机按站点/内容选择，桌面端按 kind 渲染。 */
export type LinkCardKind = "web" | "ai" | "video" | "repo" | "music" | "social" | "discord";

/** 链接卡片数据（contract v1.3.0；无图/缺 favicon 时前端用品牌色徽标兜底）。 */
export interface LinkCard {
  url: string;
  domain: string;
  siteId?: string;
  siteName?: string;
  kind?: LinkCardKind;
  title?: string;
  description?: string;
  author?: string;
  duration?: string;
  stats?: string[];
  imageMediaId?: string | null;
  avatarMediaId?: string | null;
  faviconMediaId?: string | null;
}

/** 一条文字消息里的分段：文字段 + 链接卡片段按原顺序排列。 */
export type MessageSegment =
  | { type: "text"; text: string }
  | { type: "link"; card: LinkCard };

export interface Payload {
  type: MessageType;
  text?: string;
  /** 主机生成：有链接卡片时出现，按序替换 text 渲染；旧客户端忽略并显示 text。 */
  segments?: MessageSegment[];
  mediaId?: string;
  width?: number;
  height?: number;
  size?: number;
  mimeType?: string;
  caption?: string;
  durationMs?: number;
  thumbMediaId?: string;
  name?: string;
  stickerId?: string;
  packId?: string;
  code?: string;
  callId?: string;
  phase?: "offer" | "answer" | "ice";
  sdp?: string;
  candidate?: string;
}

export interface WhaleMessage {
  id: string;
  chatId: string;
  sender: "pc" | "mobile" | "dsh" | string;
  /** 真正发这条的那台设备（pc / deviceId / dsh），装扮按它归因 */
  senderId?: string;
  ts: number;
  seq: number;
  replyTo?: string;
  status: MessageStatus;
  reasoning?: string;
  /** 编辑过的话是最后一次编辑的时间 */
  editedAt?: number;
  type: MessageType;
  payload: Payload;
}

export interface ConversationInfo {
  id: string;
  title: string;
  kind: "chat" | "ai" | "group";
  members?: string[];
  role: string;
  updatedAt: number;
  /** 本对话独立的拟人行为（缺省跟随全局设置） */
  behavior?: Record<string, number>;
  /** 本对话独立的音色（缺省跟随全局/插件配置） */
  voice?: { mode?: "rvc" | "gpt"; id?: string; coverId?: string };
  /** 本对话的完整人格 Markdown（空 = 跟随全局人格） */
  persona?: string;
  /** 对方使用语言代码：zh/ja/en/ko/fr/de/es/ru；空 = 中文 */
  language?: string;
  /** 关系标签：显示在名字右侧、AI 蓝牌左侧 */
  relationship?: string;
  /** 本对话对方头像 mediaId（空 = 沿用全局大肥鱼头像） */
  avatarMediaId?: string;
  /** 自动翻译（默认 true；仅非中文 AI 对话生效） */
  autoTranslate?: boolean;
}

/** 主机下发的译文记录。 */
export interface TranslationRecord {
  messageId: string;
  chatId: string;
  /** 译文的目标语言 */
  lang: string;
  text: string;
  sourceLang?: string;
  createdAt: number;
}

/** SSE `translation` 事件 / WS translation 帧。 */
export interface TranslationEvent {
  chatId: string;
  messageId: string;
  status: "pending" | "ready" | "error" | "removed";
  lang?: string;
  text?: string;
  sourceLang?: string;
  error?: string;
  createdAt?: number;
}

/** 桌面端当前会话的译文显示状态（由 GET /translations 与 SSE translation 合并得到）。 */
export interface TranslationState {
  status: "pending" | "ready" | "error";
  lang?: string;
  text?: string;
  sourceLang?: string;
  error?: string;
  createdAt?: number;
}

// ---------- 人格选择题 ----------

export type PersonaQuizMode = "simple" | "detailed";

export interface PersonaQuizOption {
  id: string;
  label: string;
}

export interface PersonaQuizQuestion {
  id: string;
  title: string;
  hint?: string;
  mode: "both" | "detailed";
  multi?: boolean;
  maxSelect?: number;
  options: PersonaQuizOption[];
  allowCustom?: boolean;
  customPlaceholder?: string;
}

export interface PersonaQuizMeta {
  version: number;
  title: string;
  intro: string;
  modes: { id: PersonaQuizMode; label: string; description: string; count: number }[];
  questions: PersonaQuizQuestion[];
  relationshipPresets?: string[];
}

export interface PersonaQuizAnswer {
  selected: string[];
  custom?: string;
}

export interface PersonaQuizResult {
  ok: boolean;
  markdown: string;
  filename: string;
  name: string;
  relationship: string;
}

export interface Health {
  ok: boolean;
  device: string;
  cursor: number;
  phoneOnline: boolean;
  peer: string | null;
  protocol: number;
  aiMode?: string;
  pluginOnline?: boolean;
  pluginName?: string;
  lanIp: string | null;
  dataDir: string;
  /** host 记录的应用版本（完整备份的版本门禁与展示用）。 */
  appVersion?: string;
  /** 最近一次启动时应用的完整恢复；未发生为 null。 */
  restore?: {
    appliedAt: number;
    previousDir: string;
    backupCreatedAt?: number | null;
    backupAppVersion?: string | null;
  } | null;
  wsPort: number;
  mediaPort: number;
  apiPort: number;
  /** 数据安全：自检结果与最近一次备份 */
  db?: {
    integrity: string;
    lastBackupAt: number | null;
    lastBackupFile: string | null;
    backups: number;
  };
}

export interface PairingState {
  code: string;
  expiresAt: number;
  host: string;
  port: number;
}

// ---------- DeepSeek 服务状态（status.deepseek.com，主机的 /deepseek-status 与 SSE） ----------

export type DeepSeekStatusState = "operational" | "degraded" | "partial_outage" | "full_outage" | "maintenance" | "unknown";

export interface DeepSeekStatusEvent {
  id: string;
  title: string;
  phase: string;
  impact: Exclude<DeepSeekStatusState, "unknown"> | null;
  updatedAt: string;
  startsAt: string;
  url: string;
  lastUpdate: { at: string; message: string } | null;
  affectedComponents: string[];
}

export interface DeepSeekStatus {
  state: DeepSeekStatusState;
  /** 上次成功校验到的官方原始状态；缓存过期后仍保留供提示用 */
  reportedState: Exclude<DeepSeekStatusState, "unknown"> | null;
  checking: boolean;
  stale: boolean;
  checkedAt: number | null;
  validatedAt: number | null;
  nextCheckAt: number | null;
  error: string | null;
  page: { name: string; url: string } | null;
  ongoingIncidents: DeepSeekStatusEvent[];
  inProgressMaintenances: DeepSeekStatusEvent[];
  scheduledMaintenances: DeepSeekStatusEvent[];
  pollAfterSeconds: number;
  maxStaleSeconds: number;
  statusPageUrl: string;
}

export interface Prefs {
  deviceName?: string;
  closeToTray?: boolean;
  /** 旧版手动主题（保留兼容，不再用于界面渲染；新版本用 themeMode）。 */
  theme?: "dark" | "light";
  /** 界面主题：system（默认跟随系统）/ light / dark。 */
  themeMode?: "system" | "light" | "dark";
  accent?: string;
  bubbleRadius?: number;
  /** 图片显示最大宽度（px） */
  imageMaxWidth?: number;
  /** 空间/说说图片最大宽度（px） */
  spaceImageMax?: number;
  /** 表情包显示大小（px） */
  stickerSize?: number;
  fontSize?: number;
  ai?: { maxBubbles?: number; bubbleDelayMs?: number; showReasoning?: boolean };
  decor?: { theme?: string; bubble?: string; ring?: boolean; wallpaper?: string };
  quiet?: { from?: string; to?: string };
  updateFeed?: string;
  /** 日历：到点时在应用内弹提醒（窗口在托盘时也会弹出来） */
  calendarPopup?: boolean;
  /** 日历：到点时发 Windows 静音系统通知（普通消息仍不弹） */
  calendarWindowsNotify?: boolean;
  /** 日历：到点聊天提醒方式（AI 生成 / 固定文案 / 不发） */
  calendarChatMode?: "ai" | "fixed" | "off";
  /** 日历：每天早报开关 */
  calendarMorningEnabled?: boolean;
  /** 日历：早报时间 HH:mm（默认 08:00） */
  calendarMorningTime?: string;
  /** 日历：节日/节气当天发祝福（独立于早报开关，默认开） */
  calendarFestivalGreetings?: boolean;
  /** 翻译来源：dsh=插件桥接 DSH（默认）；deepseek=主机直连 DeepSeek API */
  translationProvider?: "dsh" | "deepseek";
  /**
   * DeepSeek 翻译配置：读取时只拿到脱敏状态（hasKey/keyHint/baseUrl/model）；
   * 保存时通过 apiKey 写入/更新、clearKey 清除；密钥不会从主机回传。
   */
  translationDeepseek?: {
    hasKey?: boolean;
    keyHint?: string;
    baseUrl?: string;
    model?: string;
    apiKey?: string;
    clearKey?: boolean;
  };
  /** 聊天：网址自动抓取成微信风链接卡片（默认开；关闭后新消息不抓取、按普通文字发送） */
  linkCards?: boolean;
  [key: string]: unknown;
}

export interface State {
  health: Health;
  conversations: ConversationInfo[];
  messages: WhaleMessage[];
  unread: number;
  unreadByChat: Record<string, number>;
  typing: boolean;
  pairing: PairingState | null;
  prefs: Prefs;
  /** 长任务进度（翻唱这类），插件上报，界面显示在输入框上面 */
  tasks?: TaskInfo[];
}

export interface TaskInfo {
  id: string;
  chatId: string;
  kind: string;
  stage: string;
  label: string;
  /** 0~100；-1 表示进度不确定，只显示动效 */
  percent: number;
  status: "running" | "done" | "failed";
  note?: string;
  startedAt: number;
  updatedAt: number;
}

export interface IncomingFile {
  name: string;
  size: number;
  mimeType: string;
  bytes: Uint8Array;
  kind: "image" | "video" | "voice" | "file";
  durationMs?: number;
  width?: number;
  height?: number;
}

export interface SpaceComment {
  id: string;
  author: string;
  text: string;
  createdAt: number;
}

export interface SpaceMoment {
  id: string;
  author: string;
  text: string;
  images: string[];
  createdAt: number;
  likes: string[];
  comments: SpaceComment[];
}

export interface SpacePhoto {
  id: string;
  mediaId: string;
  caption: string;
  album: string;
  createdAt: number;
}

export interface SpaceNote {
  id: string;
  author: string;
  text: string;
  createdAt: number;
  replyTo?: string;
}

export interface HostEvent {
  type: string;
  data?: unknown;
}

// ---------- 日历 / 任务 / 提醒 ----------

export type CalendarKind = "event" | "task" | "reminder";
export type CalendarRepeat = "none" | "daily" | "weekly" | "monthly";
export type CalendarAuthor = "pc" | "mobile" | "dsh";
export type CalendarScope = "single" | "future";

/** 与主机 REST / SSE 的 CalendarItem 一致；空值显式输出 null */
export interface CalendarItem {
  id: string;
  seriesId: string | null;
  kind: CalendarKind;
  title: string;
  note: string;
  /** YYYY-MM-DD；仅无日期任务为 null */
  date: string | null;
  /** HH:mm */
  startTime: string | null;
  endTime: string | null;
  /** -1 不提醒；0/5/10/15/30 分钟；提醒固定 0 */
  remindBefore: number;
  remindAt: number | null;
  repeat: CalendarRepeat;
  done: boolean;
  doneAt: number | null;
  remindedAt: number | null;
  snoozeUntil: number | null;
  author: CalendarAuthor;
  createdAt: number;
  updatedAt: number;
}

/** 节日/节气的类型，用于展示优先级与样式。 */
export type CalendarFestivalKind = "statutory" | "traditional" | "solarTerm" | "gregorian";

export interface CalendarDayInfo {
  date: string;
  /** 法定节假日放假 / 调休上班 */
  holiday?: "rest" | "work";
  /** 官方假期名（如 春节；调休上班日也带） */
  holidayName?: string;
  /** 按展示优先级排序、已去重 */
  festivals: { name: string; kind: CalendarFestivalKind }[];
}

/** 节假日数据状态（设置页展示）。 */
export interface HolidayInfo {
  updatedAt: number;
  years: number[];
  sources: string[];
  lastError?: string;
}

/** 新建条目入参 */
export interface CalendarCreateInput {
  kind: CalendarKind;
  title: string;
  note?: string;
  date?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  remindBefore?: number;
  repeat?: CalendarRepeat;
  author?: CalendarAuthor;
}

/** 编辑条目入参（PATCH；scope 缺省 single） */
export interface CalendarUpdateInput {
  id: string;
  scope?: CalendarScope;
  title?: string;
  note?: string;
  date?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  remindBefore?: number;
  repeat?: CalendarRepeat;
}

/** 主机 calendar-due 事件载荷（UI 专用） */
export interface CalendarDueBatch {
  batchId: string;
  missed: boolean;
  at: number;
  items: CalendarItem[];
}

/** 系统通知点击后主进程发回的定位信息 */
export interface ReminderOpenPayload {
  title?: string;
  body?: string;
  date?: string;
}
