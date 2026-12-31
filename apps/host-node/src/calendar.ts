import { randomBytes } from "node:crypto";
import type { DiaryRow, MessageStore } from "./store.js";
import type { CalendarDayInfo } from "./calendar-days.js";

// ============================================================================
// 日历 / 任务 / 提醒：类型、纯函数（校验、提醒时间、重复展开、固定文案）与调度服务
// 契约见 build/calendar-contract.md
// ============================================================================

export type CalendarKind = "event" | "task" | "reminder";
export type CalendarRepeat = "none" | "daily" | "weekly" | "monthly";
export type CalendarAuthor = "pc" | "mobile" | "dsh";
export type CalendarScope = "single" | "future";
export type CalendarChatMode = "ai" | "fixed" | "off";
export type CalendarChatKind = "due" | "morning";
export type CalendarChangeReason = "create" | "update" | "delete" | "complete" | "snooze" | "due" | "morning";

/** 对外 JSON（REST / WS / SSE 统一）：字段全部显式输出，空值用 null。 */
export interface CalendarItem {
  id: string;
  seriesId: string | null;
  kind: CalendarKind;
  title: string;
  note: string;
  date: string | null;
  startTime: string | null;
  endTime: string | null;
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

/** DB 行：比对外多一个 anchorDate（重复系列的锚定日期，不对外输出）。 */
export interface CalendarRow extends CalendarItem {
  anchorDate: string | null;
}

export interface CalendarUiBatch {
  batchId: string;
  missed: boolean;
  at: number;
  items: CalendarItem[];
}

export interface CalendarChatEvent {
  batchId: string;
  kind: CalendarChatKind;
  chatId: string;
  items: CalendarItem[];
  fixedText: string;
  date?: string;
  /** 当天节日/节气（早报祝福用；无则不出现） */
  festivals?: string[];
}

export interface CalendarRange {
  from: string;
  to: string;
}

export interface CalendarChatTarget {
  chatId: string;
  isAi: boolean;
}

export interface CalendarConversationLike {
  id: string;
  kind: string;
}

// ---------------- 常量 ----------------

/** 重复系列向后展开的天数（从「今天」或「起始日」里较晚的那个开始算）。 */
export const CALENDAR_HORIZON_DAYS = 730;
/** 历史回填最多回看的天数：起始日太老时最早从 today - 365 开始生成，避免一次生成几千行。 */
export const CALENDAR_HISTORY_DAYS = 365;
export const CALENDAR_TICK_MS = 5000;
/** 超过 2 分钟算错过（只弹补看、不发聊天）。 */
export const CALENDAR_MISSED_MS = 120000;
/** 补看弹窗只列最近 7 天错过的；更早的只标记 remindedAt 不弹。 */
export const CALENDAR_MISSED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** AI 聊天提醒未 claim 时的兜底等待时间。 */
export const CALENDAR_FALLBACK_MS = 45000;
/** 允许的提前提醒分钟数；-1 表示不提醒。 */
export const CALENDAR_REMIND_OPTIONS: readonly number[] = [-1, 0, 5, 10, 15, 30];
export const CALENDAR_DEFAULT_MORNING_TIME = "08:00";
/** 早报截止时间：12:00（含），超过不补发。 */
export const CALENDAR_MORNING_DEADLINE_MINUTES = 12 * 60;
export const CALENDAR_MORNING_META_KEY = "calendar_morning_date";
export const CALENDAR_RANGE_BACK_DAYS = 30;
export const CALENDAR_RANGE_FORWARD_DAYS = 90;
export const CALENDAR_BATCH_QUEUE_LIMIT = 100;

const CALENDAR_KINDS: readonly CalendarKind[] = ["event", "task", "reminder"];
const CALENDAR_REPEATS: readonly CalendarRepeat[] = ["none", "daily", "weekly", "monthly"];
const CALENDAR_AUTHORS: readonly CalendarAuthor[] = ["pc", "mobile", "dsh"];

// ---------------- 错误 ----------------

/** 业务校验错误：status 400 是输入不合法、404 是不存在；API/WS 按这个映射响应。 */
export class CalendarError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 = 400,
  ) {
    super(message);
    this.name = "CalendarError";
  }
}

// ---------------- 本地日期 / 时间（一律主机本地时区） ----------------

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_PATTERN = /^(\d{1,2}):(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatLocalDate(date: Date): string {
  return date.getFullYear() + "-" + pad2(date.getMonth() + 1) + "-" + pad2(date.getDate());
}

/** 本地日期 YYYY-MM-DD；offsetDays 相对 now 所在的那一天。 */
export function localDateAt(now: number | Date = Date.now(), offsetDays = 0): string {
  const base = now instanceof Date ? now : new Date(now);
  return formatLocalDate(new Date(base.getFullYear(), base.getMonth(), base.getDate() + offsetDays));
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

export function isValidCalendarDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = DATE_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1) return false;
  return day <= daysInMonth(year, month);
}

/** 接受 HH:mm 或 H:mm，归一化成两位小时；非法返回 null。 */
export function normalizeCalendarTime(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const match = TIME_PATTERN.exec(raw.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return pad2(hour) + ":" + pad2(minute);
}

export function calendarTimeToMinutes(time: string): number {
  const [hour = "0", minute = "0"] = time.split(":");
  return (Number(hour) || 0) * 60 + (Number(minute) || 0);
}

/** 本地时区下 date + HH:mm 的 epoch ms。 */
export function localDateTimeMs(date: string, time = "00:00"): number {
  const match = DATE_PATTERN.exec(date);
  if (!match) throw new CalendarError("日期格式应为 YYYY-MM-DD");
  const [hour = 0, minute = 0] = time.split(":").map((part) => Number(part) || 0);
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), hour, minute, 0, 0).getTime();
}

/** 日期加减天数（跨月/跨年/闰年由 Date 处理，本地时区）。 */
export function addCalendarDays(date: string, days: number): string {
  const match = DATE_PATTERN.exec(date);
  if (!match) throw new CalendarError("日期格式应为 YYYY-MM-DD");
  return formatLocalDate(new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days));
}

/** to - from 的天数（按公历日，不受夏令时影响）。 */
export function calendarDayDiff(from: string, to: string): number {
  const a = DATE_PATTERN.exec(from);
  const b = DATE_PATTERN.exec(to);
  if (!a || !b) throw new CalendarError("日期格式应为 YYYY-MM-DD");
  const start = Date.UTC(Number(a[1]), Number(a[2]) - 1, Number(a[3]));
  const end = Date.UTC(Number(b[1]), Number(b[2]) - 1, Number(b[3]));
  return Math.round((end - start) / DAY_MS);
}

export function localMinutesOfDay(now: number | Date = Date.now()): number {
  const date = now instanceof Date ? now : new Date(now);
  return date.getHours() * 60 + date.getMinutes();
}

export function maxCalendarDate(a: string, b: string): string {
  return a > b ? a : b;
}

/** 重复系列的 horizon：max(today, anchor) + 730 天。 */
export function calendarHorizonDate(today: string, anchorDate: string): string {
  return addCalendarDays(maxCalendarDate(today, anchorDate), CALENDAR_HORIZON_DAYS);
}

/** 重复系列的历史生成下界：max(anchor, today - 365)，避免一次生成几千行历史。 */
export function calendarGenerationStart(anchorDate: string, today: string): string {
  return maxCalendarDate(anchorDate, addCalendarDays(today, -CALENDAR_HISTORY_DAYS));
}

// ---------------- 重复展开 ----------------

/**
 * 按重复规则列出 [fromDate, toDate] 内的 occurrence 日期（含两端）。
 * monthly 按 anchor 的「日」每月取一次，小月取月末：1/31 → 2/28 → 3/31。
 */
export function repeatDatesBetween(
  anchorDate: string,
  repeat: CalendarRepeat,
  fromDate: string,
  toDate: string,
): string[] {
  if (repeat === "none" || fromDate > toDate) return [];
  if (!DATE_PATTERN.test(anchorDate) || !DATE_PATTERN.test(fromDate) || !DATE_PATTERN.test(toDate)) {
    throw new CalendarError("日期格式应为 YYYY-MM-DD");
  }
  const dates: string[] = [];
  if (repeat === "daily" || repeat === "weekly") {
    const step = repeat === "daily" ? 1 : 7;
    const diff = calendarDayDiff(anchorDate, fromDate);
    const steps = diff <= 0 ? 0 : Math.ceil(diff / step);
    let current = addCalendarDays(anchorDate, steps * step);
    for (let guard = 0; guard < 5000 && current <= toDate; guard += 1) {
      if (current >= fromDate) dates.push(current);
      current = addCalendarDays(current, step);
    }
    return dates;
  }
  // monthly：从 anchor 所在月份（或 fromDate 所在月份，取较晚的）开始逐月推进
  const anchor = DATE_PATTERN.exec(anchorDate)!;
  const from = DATE_PATTERN.exec(fromDate)!;
  const anchorDay = Number(anchor[3]);
  let monthIndex = Math.max(
    Number(anchor[1]) * 12 + (Number(anchor[2]) - 1),
    Number(from[1]) * 12 + (Number(from[2]) - 1),
  );
  for (let guard = 0; guard < 2400; guard += 1) {
    const year = Math.floor(monthIndex / 12);
    const month = (monthIndex % 12) + 1;
    const day = Math.min(anchorDay, daysInMonth(year, month));
    const current = year + "-" + pad2(month) + "-" + pad2(day);
    if (current > toDate) break;
    if (current >= fromDate && current >= anchorDate) dates.push(current);
    monthIndex += 1;
  }
  return dates;
}

// ---------------- 提醒时间 / 字段校验 ----------------

export interface CalendarFields {
  kind: CalendarKind;
  title: string;
  note: string;
  date: string | null;
  startTime: string | null;
  endTime: string | null;
  remindBefore: number;
  repeat: CalendarRepeat;
}

/** 按契约统一算 remindAt（本地时区）：event/task 是「基准时间 - 提前分钟」，reminder 就是到点。 */
export function computeCalendarRemindAt(input: {
  kind: CalendarKind;
  date: string | null;
  startTime: string | null;
  remindBefore: number;
}): number | null {
  const { kind, date, startTime, remindBefore } = input;
  if (!date) return null;
  if (kind === "reminder") return startTime ? localDateTimeMs(date, startTime) : null;
  if (remindBefore === -1) return null;
  if (kind === "event") {
    if (!startTime) return null;
    return localDateTimeMs(date, startTime) - remindBefore * 60000;
  }
  // 任务：没填时间按当天 09:00 算
  return localDateTimeMs(date, startTime ?? "09:00") - remindBefore * 60000;
}

export function parseCalendarKind(raw: unknown): CalendarKind {
  if (raw === "event" || raw === "task" || raw === "reminder") return raw;
  throw new CalendarError("类型只能是 event / task / reminder");
}

export function parseCalendarScope(raw: unknown): CalendarScope {
  if (raw === undefined || raw === null || raw === "") return "single";
  if (raw === "single" || raw === "future") return raw;
  throw new CalendarError("scope 只能是 single 或 future");
}

function parseTitleField(raw: unknown, fallback: string): string {
  if (raw === undefined) {
    if (!fallback) throw new CalendarError("标题不能为空");
    return fallback;
  }
  if (typeof raw !== "string") throw new CalendarError("标题不能为空");
  const title = raw.trim();
  if (!title) throw new CalendarError("标题不能为空");
  if (title.length > 200) throw new CalendarError("标题最长 200 字");
  return title;
}

function parseNoteField(raw: unknown, fallback: string): string {
  if (raw === undefined) return fallback;
  if (raw === null) return "";
  if (typeof raw !== "string") throw new CalendarError("备注格式不对");
  if (raw.length > 2000) throw new CalendarError("备注最长 2000 字");
  return raw;
}

/** null / 空串 = 没填（清空），undefined = 没传（PATCH 沿用旧值）。 */
function parseDateField(raw: unknown, fallback: string | null): string | null {
  if (raw === undefined) return fallback;
  if (raw === null) return null;
  if (typeof raw !== "string") throw new CalendarError("日期格式应为 YYYY-MM-DD");
  const value = raw.trim();
  if (!value) return null;
  if (!isValidCalendarDate(value)) throw new CalendarError("日期格式应为 YYYY-MM-DD");
  return value;
}

function parseTimeField(raw: unknown, fallback: string | null): string | null {
  if (raw === undefined) return fallback;
  if (raw === null) return null;
  if (typeof raw !== "string") throw new CalendarError("时间格式应为 HH:mm");
  const value = raw.trim();
  if (!value) return null;
  const normalized = normalizeCalendarTime(value);
  if (!normalized) throw new CalendarError("时间格式应为 HH:mm");
  return normalized;
}

function parseAuthorField(raw: unknown): CalendarAuthor {
  if (raw === undefined || raw === null || raw === "") return "pc";
  if (typeof raw === "string" && CALENDAR_AUTHORS.includes(raw as CalendarAuthor)) return raw as CalendarAuthor;
  throw new CalendarError("author 只能是 pc / mobile / dsh");
}

function defaultRemindBefore(kind: CalendarKind, date: string | null): number {
  if (kind === "reminder") return 0;
  if (kind === "task" && !date) return -1;
  return 10;
}

/** reminder 强制 0；无日期任务强制 -1；其余按传入（缺省用旧值/默认 10）校验。 */
function resolveRemindBefore(raw: unknown, fallback: number, kind: CalendarKind, date: string | null): number {
  if (kind === "reminder") return 0;
  if (kind === "task" && !date) return -1;
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "number" || !Number.isFinite(raw) || !CALENDAR_REMIND_OPTIONS.includes(raw)) {
    throw new CalendarError("提前提醒只能是不提醒、到点、提前 5/10/15/30 分钟");
  }
  return raw;
}

function resolveRepeat(raw: unknown, fallback: CalendarRepeat, kind: CalendarKind, date: string | null): CalendarRepeat {
  let repeat = fallback;
  if (raw !== undefined && raw !== null) {
    if (typeof raw !== "string" || !CALENDAR_REPEATS.includes(raw as CalendarRepeat)) {
      throw new CalendarError("重复规则只能是 none / daily / weekly / monthly");
    }
    repeat = raw as CalendarRepeat;
  }
  // 无日期任务不支持重复
  if (kind === "task" && !date) return "none";
  return repeat;
}

/**
 * 按 kind 做最终归一化与校验，并算 remindAt：
 * - event：date 必填，startTime 缺省补 09:00，endTime 必须晚于 startTime；
 * - reminder：date + startTime 必填，endTime=null，remindBefore 强制 0；
 * - task：有日期时 startTime 可空、endTime=null；无日期时全部固定为不提醒/不重复。
 */
export function validateCalendarFields(input: CalendarFields): { fields: CalendarFields; remindAt: number | null } {
  const { kind, title, note } = input;
  let { date, startTime, endTime, remindBefore, repeat } = input;
  if (kind === "event") {
    if (!date) throw new CalendarError("日程需要先选日期");
    if (!startTime) startTime = "09:00";
    if (endTime !== null && endTime <= startTime) throw new CalendarError("结束时间要晚于开始时间");
  } else if (kind === "reminder") {
    if (!date) throw new CalendarError("提醒需要先选日期");
    if (!startTime) throw new CalendarError("提醒需要填写时间");
    endTime = null;
    remindBefore = 0;
  } else {
    endTime = null;
    if (!date) {
      startTime = null;
      remindBefore = -1;
      repeat = "none";
    }
  }
  const remindAt = computeCalendarRemindAt({ kind, date, startTime, remindBefore });
  return { fields: { kind, title, note, date, startTime, endTime, remindBefore, repeat }, remindAt };
}

export interface ParsedCalendarCreate {
  fields: CalendarFields;
  author: CalendarAuthor;
  remindAt: number | null;
}

/** 新建入参校验：未知字段忽略；不合法一律 CalendarError(400)。 */
export function parseCalendarCreate(raw: Record<string, unknown>): ParsedCalendarCreate {
  const kind = parseCalendarKind(raw.kind);
  const title = parseTitleField(raw.title, "");
  const note = parseNoteField(raw.note, "");
  const date = parseDateField(raw.date, null);
  const startTime = parseTimeField(raw.startTime, null);
  const endTime = parseTimeField(raw.endTime, null);
  const author = parseAuthorField(raw.author);
  const remindBefore = resolveRemindBefore(raw.remindBefore, defaultRemindBefore(kind, date), kind, date);
  const repeat = resolveRepeat(raw.repeat, "none", kind, date);
  const validated = validateCalendarFields({ kind, title, note, date, startTime, endTime, remindBefore, repeat });
  return { fields: validated.fields, author, remindAt: validated.remindAt };
}

interface MergedCalendarPatch extends CalendarFields {
  remindAt: number | null;
  dateGiven: boolean;
  dateChanged: boolean;
  repeatChanged: boolean;
}

/** PATCH：未传的字段沿用旧值，传了的字段逐个校验，再按合并后的值重算 remindAt / kind 规则。 */
function mergeCalendarPatch(existing: CalendarRow, raw: Record<string, unknown>): MergedCalendarPatch {
  const kind = existing.kind;
  const dateGiven = raw.date !== undefined;
  const date = parseDateField(raw.date, existing.date);
  const title = parseTitleField(raw.title, existing.title);
  const note = parseNoteField(raw.note, existing.note);
  const startTime = raw.startTime !== undefined ? parseTimeField(raw.startTime, existing.startTime) : existing.startTime;
  const endTime = raw.endTime !== undefined ? parseTimeField(raw.endTime, existing.endTime) : existing.endTime;
  const remindBefore = resolveRemindBefore(raw.remindBefore, existing.remindBefore, kind, date);
  const repeat = resolveRepeat(raw.repeat, existing.repeat, kind, date);
  const validated = validateCalendarFields({ kind, title, note, date, startTime, endTime, remindBefore, repeat });
  return {
    ...validated.fields,
    remindAt: validated.remindAt,
    dateGiven,
    dateChanged: validated.fields.date !== existing.date,
    repeatChanged: validated.fields.repeat !== existing.repeat,
  };
}

/** remindAt 变了才重置提醒状态；没变就保留（包括 done 状态，调用方不传 done）。 */
function reminderStateFor(
  current: CalendarRow,
  nextRemindAt: number | null,
): { remindedAt: number | null; snoozeUntil: number | null } {
  if (current.remindAt === nextRemindAt) return { remindedAt: current.remindedAt, snoozeUntil: current.snoozeUntil };
  return { remindedAt: null, snoozeUntil: null };
}

function writableFields(merged: MergedCalendarPatch): Partial<Omit<CalendarRow, "id" | "createdAt">> {
  return {
    title: merged.title,
    note: merged.note,
    date: merged.date,
    startTime: merged.startTime,
    endTime: merged.endTime,
    remindBefore: merged.remindBefore,
    repeat: merged.repeat,
    remindAt: merged.remindAt,
  };
}

// ---------------- 对外转换 / 固定文案 / 会话选择 ----------------

/** DB 行 → 对外 JSON：显式列出所有字段（不输出 anchorDate）。 */
export function toCalendarItem(row: CalendarRow): CalendarItem {
  return {
    id: row.id,
    seriesId: row.seriesId,
    kind: row.kind,
    title: row.title,
    note: row.note,
    date: row.date,
    startTime: row.startTime,
    endTime: row.endTime,
    remindBefore: row.remindBefore,
    remindAt: row.remindAt,
    repeat: row.repeat,
    done: row.done,
    doneAt: row.doneAt,
    remindedAt: row.remindedAt,
    snoozeUntil: row.snoozeUntil,
    author: row.author,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function calendarKindName(kind: CalendarKind): "日程" | "任务" | "提醒" {
  return kind === "event" ? "日程" : kind === "task" ? "任务" : "提醒";
}

/** 到点固定文案（纯函数）：只含标题/时间，不含备注；多条用换行连接。 */
export function calendarFixedText(items: CalendarItem[]): string {
  return items
    .map((item) => {
      if (item.kind === "reminder") return "⏰ 提醒：" + item.title;
      const time = item.startTime ? "（" + item.startTime + "）" : "";
      return "⏰ " + calendarKindName(item.kind) + "：" + item.title + time;
    })
    .join("\n");
}

/** 早报固定摘要（纯函数）：☀️ 今天有 N 件事：\n· 09:00 开会（日程）…；有节日/节气时追加祝福行。 */
export function calendarMorningText(items: CalendarItem[], festivals: string[] = []): string {
  const lines = items.map(
    (item) => "· " + (item.startTime ?? "全天") + " " + item.title + "（" + calendarKindName(item.kind) + "）",
  );
  const parts: string[] = [];
  if (items.length > 0) parts.push("☀️ 今天有 " + items.length + " 件事：\n" + lines.join("\n"));
  if (festivals.length > 0) parts.push("今天是" + festivals.join("、") + "，愿你今天过得开心。");
  return parts.join("\n");
}

export function normalizeCalendarChatMode(raw: unknown): CalendarChatMode {
  return raw === "fixed" || raw === "off" ? raw : "ai";
}

export function normalizeCalendarMorningTime(raw: unknown): string {
  return normalizeCalendarTime(raw) ?? CALENDAR_DEFAULT_MORNING_TIME;
}

/** 到点/早报发到哪个会话：优先 ai:default，其次第一个 AI 会话，否则主聊天（非 AI）。 */
export function pickCalendarChat(conversations: CalendarConversationLike[]): CalendarChatTarget {
  const preferred = conversations.find((item) => item.id === "ai:default");
  if (preferred) return { chatId: preferred.id, isAi: preferred.kind === "ai" };
  const firstAi = conversations.find((item) => item.kind === "ai");
  if (firstAi) return { chatId: firstAi.id, isAi: true };
  return { chatId: "chat", isAi: false };
}

// ---------------- id 生成 ----------------

function randomSuffix(bytes = 4): string {
  return randomBytes(bytes).toString("hex");
}

export function newCalendarItemId(): string {
  return "c_" + Date.now().toString(36) + "_" + randomSuffix(4);
}

export function newCalendarSeriesId(): string {
  return "s_" + Date.now().toString(36) + "_" + randomSuffix(4);
}

function newBatchId(): string {
  return "b_" + Date.now().toString(36) + "_" + randomSuffix(4);
}

// ---------------- 服务 ----------------

export interface CalendarServiceDeps {
  store: MessageStore;
  /** 发 host 事件（SSE 层决定发给谁）：calendar / calendar-due / calendar-chat。 */
  publish: (type: string, data?: unknown) => void;
  sendFromDsh: (text: string, chatId: string) => Promise<unknown>;
  pluginOnline: () => boolean;
  prefs: () => Record<string, unknown>;
  uiOnline: () => boolean;
  resolveChat: () => CalendarChatTarget;
  /** 广播 WS calendar 帧 refresh 给所有已连接手机。 */
  broadcastRefresh: () => void;
  log: (message: string) => void;
  /** 节日/节气元数据（v1.4）：[from,to] 每天一条；未接入时为空。 */
  dayInfo?: (from: string, to: string) => CalendarDayInfo[];
  /** 某天节日/节气名称（v1.4 早报祝福用；未接入时为空）。 */
  festivalNames?: (date: string) => string[];
}

/**
 * 日历业务 + 调度：CRUD、重复展开/扩写、到点/错过/早报、claim 兜底。
 * host.ts 只做薄封装；REST 与 WS 都走这里同一套逻辑。
 */
export class CalendarService {
  /** UI 不在线时攒着的 calendar-due 批次；/events 连上后由 host.setUiOnline(true) 刷出。 */
  readonly pendingUiBatches: CalendarUiBatch[] = [];
  private readonly fallbacks = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; chatId: string; fixedText: string }
  >();

  constructor(private readonly deps: CalendarServiceDeps) {}

  /** 还没被 claim / 没到点的 AI 兜底定时器数量（测试/诊断用）。 */
  get fallbackCount(): number {
    return this.fallbacks.size;
  }

  // ---------- CRUD ----------

  /** 新建：返回首条（anchor）item 与实际创建的行数（系列会展开多行）。 */
  create(raw: Record<string, unknown>, now = Date.now()): { item: CalendarItem; created: number } {
    const parsed = parseCalendarCreate(raw);
    const today = localDateAt(now);
    const anchorDate = parsed.fields.date;
    const repeat = parsed.fields.repeat;
    const seriesId = repeat !== "none" && anchorDate ? newCalendarSeriesId() : null;
    const anchorRow: CalendarRow = {
      id: newCalendarItemId(),
      seriesId,
      kind: parsed.fields.kind,
      title: parsed.fields.title,
      note: parsed.fields.note,
      date: anchorDate,
      startTime: parsed.fields.startTime,
      endTime: parsed.fields.endTime,
      remindBefore: parsed.fields.remindBefore,
      remindAt: parsed.remindAt,
      repeat,
      anchorDate: seriesId ? anchorDate : null,
      done: false,
      doneAt: null,
      remindedAt: null,
      snoozeUntil: null,
      author: parsed.author,
      createdAt: now,
      updatedAt: now,
    };
    let created = 1;
    this.deps.store.transaction(() => {
      this.deps.store.calendarInsert(anchorRow);
      if (seriesId && anchorDate) {
        // anchor 行已插入：extendSeries 会按已有日期跳过 anchor，只补后面的 occurrence
        created += this.extendSeries({
          seriesId,
          anchorDate,
          repeat,
          fromDate: calendarGenerationStart(anchorDate, today),
          horizonDate: calendarHorizonDate(today, anchorDate),
          template: anchorRow,
          now,
        });
      }
    });
    this.notifyChange("create", anchorRow.id);
    return { item: toCalendarItem(anchorRow), created };
  }

  /** 编辑：scope=single（默认）只动当前行；scope=future 从这一次起；返回当前行与影响行数。 */
  update(raw: Record<string, unknown>, now = Date.now()): { item: CalendarItem; updated: number } {
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!id) throw new CalendarError("缺少 id");
    const scope = parseCalendarScope(raw.scope);
    const outcome = this.deps.store.transaction(() => {
      const existing = this.deps.store.calendarGet(id);
      if (!existing) throw new CalendarError("日历条目不存在", 404);
      if (raw.kind !== undefined) {
        const kind = parseCalendarKind(raw.kind);
        if (kind !== existing.kind) throw new CalendarError("不能修改类型");
      }
      if (existing.seriesId !== null) {
        return scope === "future"
          ? this.updateSeriesFuture(existing, raw, now)
          : this.updateSeriesSingle(existing, raw, now);
      }
      return this.updateStandalone(existing, raw, scope, now);
    });
    this.notifyChange("update", outcome.item.id);
    return outcome;
  }

  /** 完成 / 取消完成：只改本行 done/done_at，不动提醒状态、不影响系列其它行。 */
  complete(id: unknown, done?: unknown, now = Date.now()): CalendarItem {
    const targetId = typeof id === "string" ? id.trim() : "";
    if (!targetId) throw new CalendarError("缺少 id");
    if (done !== undefined && done !== null && typeof done !== "boolean") {
      throw new CalendarError("done 应为布尔值");
    }
    const nextDone = done !== false;
    const row = this.deps.store.calendarGet(targetId);
    if (!row) throw new CalendarError("日历条目不存在", 404);
    const doneAt = nextDone ? (row.done && row.doneAt !== null ? row.doneAt : now) : null;
    const updated = this.deps.store.calendarUpdate(targetId, { done: nextDone, doneAt, updatedAt: now });
    if (!updated) throw new CalendarError("日历条目不存在", 404);
    this.notifyChange("complete", targetId);
    return toCalendarItem(updated);
  }

  /** 稍后提醒：1–120 分钟；done=0；未到点的取 max(remindAt, now+minutes)。 */
  snooze(id: unknown, minutesRaw: unknown, now = Date.now()): CalendarItem {
    const targetId = typeof id === "string" ? id.trim() : "";
    if (!targetId) throw new CalendarError("缺少 id");
    if (minutesRaw === null || minutesRaw === undefined || typeof minutesRaw === "boolean") {
      throw new CalendarError("稍后时间只能是 1–120 分钟");
    }
    const minutes = Number(minutesRaw);
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 120) {
      throw new CalendarError("稍后时间只能是 1–120 分钟");
    }
    const row = this.deps.store.calendarGet(targetId);
    if (!row) throw new CalendarError("日历条目不存在", 404);
    if (row.remindAt === null) throw new CalendarError("这条没有设置提醒，不能稍后提醒");
    const nextSnooze = Math.max(row.remindAt, now + Math.round(minutes * 60000));
    const updated = this.deps.store.calendarUpdate(targetId, {
      done: false,
      doneAt: null,
      remindedAt: row.remindedAt ?? now,
      snoozeUntil: nextSnooze,
      updatedAt: now,
    });
    if (!updated) throw new CalendarError("日历条目不存在", 404);
    this.notifyChange("snooze", targetId);
    return toCalendarItem(updated);
  }

  /**
   * 删除：
   * - scope=single：重复条目先把日期记进 calendar_skips 再删行；非重复直接删；
   * - scope=future：删同系列 date >= 当前日期的行，剩余历史行脱离系列（series_id=NULL，保留 repeat 展示）。
   */
  remove(id: unknown, scopeRaw?: unknown): { removed: number } {
    const targetId = typeof id === "string" ? id.trim() : "";
    if (!targetId) throw new CalendarError("缺少 id");
    const scope = parseCalendarScope(scopeRaw);
    const outcome = this.deps.store.transaction(() => {
      const row = this.deps.store.calendarGet(targetId);
      if (!row) throw new CalendarError("日历条目不存在", 404);
      if (scope === "future" && row.seriesId && row.date) {
        const removed = this.deps.store.calendarDeleteSeriesFrom(row.seriesId, row.date);
        this.deps.store.calendarDetachSeriesBefore(row.seriesId, row.date);
        return { removed, id: row.id };
      }
      if (row.seriesId && row.date) this.deps.store.calendarAddSkip(row.seriesId, row.date);
      const removed = this.deps.store.calendarDelete(row.id) ? 1 : 0;
      return { removed, id: row.id };
    });
    this.notifyChange("delete", outcome.id);
    return { removed: outcome.removed };
  }

  // ---------- 查询 ----------

  /** from/to 校验与缺省：缺省今天-30 / 今天+90；单边越界时按另一边补 30/90 天。 */
  parseRange(fromRaw?: unknown, toRaw?: unknown, now = Date.now()): CalendarRange {
    const today = localDateAt(now);
    const parse = (raw: unknown, field: string): string | null => {
      if (raw === undefined || raw === null) return null;
      if (typeof raw !== "string") throw new CalendarError(field + " 日期格式应为 YYYY-MM-DD");
      const value = raw.trim();
      if (!value) return null;
      if (!isValidCalendarDate(value)) throw new CalendarError(field + " 日期格式应为 YYYY-MM-DD");
      return value;
    };
    const givenFrom = parse(fromRaw, "from");
    const givenTo = parse(toRaw, "to");
    if (givenFrom && givenTo && givenFrom > givenTo) throw new CalendarError("开始日期不能晚于结束日期");
    let from = givenFrom ?? addCalendarDays(today, -CALENDAR_RANGE_BACK_DAYS);
    let to = givenTo ?? addCalendarDays(today, CALENDAR_RANGE_FORWARD_DAYS);
    if (from > to) {
      if (givenFrom && !givenTo) to = addCalendarDays(givenFrom, CALENDAR_RANGE_FORWARD_DAYS);
      else if (givenTo && !givenFrom) from = addCalendarDays(givenTo, -CALENDAR_RANGE_BACK_DAYS);
    }
    return { from, to };
  }

  /** GET /calendar：区间内条目 + 无日期任务 + 节日/节气元数据；调用前先扩写 horizon。 */
  list(fromRaw?: unknown, toRaw?: unknown): { items: CalendarItem[]; undated: CalendarItem[]; days: CalendarDayInfo[] } {
    const { from, to } = this.parseRange(fromRaw, toRaw);
    this.ensureHorizon();
    return {
      items: this.deps.store.calendarBetween(from, to).map(toCalendarItem),
      undated: this.deps.store.calendarUndated().map(toCalendarItem),
      days: this.safeDays(from, to),
    };
  }

  /** WS calendar.state：区间条目 + 无日期任务 + 区间日记。 */
  state(
    fromRaw?: unknown,
    toRaw?: unknown,
  ): { from: string; to: string; items: CalendarItem[]; undated: CalendarItem[]; diaries: DiaryRow[]; days: CalendarDayInfo[] } {
    const { from, to } = this.parseRange(fromRaw, toRaw);
    this.ensureHorizon();
    return {
      from,
      to,
      items: this.deps.store.calendarBetween(from, to).map(toCalendarItem),
      undated: this.deps.store.calendarUndated().map(toCalendarItem),
      diaries: this.deps.store.diariesBetween(from, to),
      days: this.safeDays(from, to),
    };
  }

  /** 节日数据坏了也不能拖垮日历主流程。 */
  private safeDays(from: string, to: string): CalendarDayInfo[] {
    try {
      return this.deps.dayInfo?.(from, to) ?? [];
    } catch (error) {
      this.deps.log("读取节日/节气元数据失败：" + String(error));
      return [];
    }
  }

  private safeFestivalNames(date: string): string[] {
    try {
      return this.deps.festivalNames?.(date) ?? [];
    } catch (error) {
      this.deps.log("读取当天节日/节气失败：" + String(error));
      return [];
    }
  }

  // ---------- 重复展开 / 扩写 ----------

  /**
   * 扩写所有系列到 horizon：读每个系列最新一行，repeat!=none 且最新 date < 今天+730 时补齐。
   * 跳过 calendar_skips 与已存在的 (series_id, date)；新行复制最新行内容（不复制 done/提醒状态）。
   */
  ensureHorizon(now = Date.now()): number {
    const today = localDateAt(now);
    const checkLine = addCalendarDays(today, CALENDAR_HORIZON_DAYS);
    return this.deps.store.transaction(() => {
      let created = 0;
      for (const seriesId of this.deps.store.calendarSeriesIds()) {
        const latest = this.deps.store.calendarLatestInSeries(seriesId);
        if (!latest || !latest.date || latest.repeat === "none") continue;
        if (latest.date >= checkLine) continue;
        const anchorDate = latest.anchorDate ?? latest.date;
        created += this.extendSeries({
          seriesId,
          anchorDate,
          repeat: latest.repeat,
          fromDate: calendarGenerationStart(anchorDate, today),
          horizonDate: calendarHorizonDate(today, anchorDate),
          template: latest,
          now,
        });
      }
      return created;
    });
  }

  /** 按规则补 [fromDate, horizonDate] 区间内缺失的 occurrence，返回新增行数。 */
  private extendSeries(opts: {
    seriesId: string;
    anchorDate: string;
    repeat: CalendarRepeat;
    fromDate: string;
    horizonDate: string;
    template: CalendarRow;
    now: number;
  }): number {
    const dates = repeatDatesBetween(opts.anchorDate, opts.repeat, opts.fromDate, opts.horizonDate);
    if (dates.length === 0) return 0;
    const existing = new Set<string>();
    for (const row of this.deps.store.calendarSeries(opts.seriesId)) {
      if (row.date) existing.add(row.date);
    }
    const skips = this.deps.store.calendarSkips(opts.seriesId);
    const rows: CalendarRow[] = [];
    for (const date of dates) {
      if (existing.has(date) || skips.has(date)) continue;
      rows.push(
        buildOccurrenceRow(date, opts.template, opts.seriesId, opts.anchorDate, opts.repeat, opts.now),
      );
    }
    if (rows.length > 0) this.deps.store.calendarInsertMany(rows);
    return rows.length;
  }

  // ---------- 编辑分支 ----------

  private updateSeriesSingle(
    existing: CalendarRow,
    raw: Record<string, unknown>,
    now: number,
  ): { item: CalendarItem; updated: number } {
    const seriesId = existing.seriesId as string;
    const merged = mergeCalendarPatch(existing, raw);
    // 先拦「清空日期」：无日期任务会被强制 repeat=none，别让它误报成改重复规则
    if (merged.dateGiven && merged.dateChanged && !merged.date) throw new CalendarError("重复条目不能清空日期");
    if (merged.repeatChanged) throw new CalendarError("修改重复规则请选择「从这一次起」");
    if (merged.dateGiven && merged.dateChanged) {
      const newDate = merged.date;
      if (!newDate) throw new CalendarError("重复条目不能清空日期");
      const clash = this.deps.store
        .calendarSeries(seriesId)
        .some((row) => row.id !== existing.id && row.date === newDate);
      if (clash) throw new CalendarError("这一天已经有重复项了");
      // 原日期记进 skips（防止扩写又生成回来）；新日期若曾在 skips 里，解除
      if (existing.date) this.deps.store.calendarAddSkip(seriesId, existing.date);
      this.deps.store.calendarRemoveSkip(seriesId, newDate);
    }
    const updated = this.deps.store.calendarUpdate(existing.id, {
      ...writableFields(merged),
      ...reminderStateFor(existing, merged.remindAt),
      updatedAt: now,
    });
    if (!updated) throw new CalendarError("日历条目不存在", 404);
    this.ensureHorizon(now);
    return { item: toCalendarItem(updated), updated: 1 };
  }

  private updateSeriesFuture(
    existing: CalendarRow,
    raw: Record<string, unknown>,
    now: number,
  ): { item: CalendarItem; updated: number } {
    const seriesId = existing.seriesId as string;
    const merged = mergeCalendarPatch(existing, raw);
    const currentDate = existing.date;
    if (!currentDate) throw new CalendarError("这一条没有日期，不能按系列修改");
    if (merged.dateChanged) throw new CalendarError("从这一次起修改不能改日期");
    const today = localDateAt(now);

    if (!merged.repeatChanged) {
      // 重复规则不变：更新同 series_id 且 date >= 当前 date 的所有行，done/doneAt 保留
      const rows = this.deps.store
        .calendarSeries(seriesId)
        .filter((row) => row.date !== null && row.date >= currentDate);
      let updatedCount = 0;
      for (const row of rows) {
        const nextRemindAt = computeCalendarRemindAt({
          kind: row.kind,
          date: row.date,
          startTime: merged.startTime,
          remindBefore: merged.remindBefore,
        });
        const updatedRow = this.deps.store.calendarUpdate(row.id, {
          title: merged.title,
          note: merged.note,
          startTime: merged.startTime,
          endTime: merged.endTime,
          remindBefore: merged.remindBefore,
          repeat: merged.repeat,
          remindAt: nextRemindAt,
          ...reminderStateFor(row, nextRemindAt),
          updatedAt: now,
        });
        if (updatedRow) updatedCount += 1;
      }
      this.ensureHorizon(now);
      const item = this.deps.store.calendarGet(existing.id);
      if (!item) throw new CalendarError("日历条目不存在", 404);
      return { item: toCalendarItem(item), updated: updatedCount };
    }

    // 重复规则改变：删掉当前日期之后的行（当前行保留，改 repeat + anchor_date=当前 date）
    this.deps.store.calendarDeleteSeriesFrom(seriesId, addCalendarDays(currentDate, 1));
    const updated = this.deps.store.calendarUpdate(existing.id, {
      title: merged.title,
      note: merged.note,
      startTime: merged.startTime,
      endTime: merged.endTime,
      remindBefore: merged.remindBefore,
      repeat: merged.repeat,
      anchorDate: currentDate,
      remindAt: merged.remindAt,
      ...reminderStateFor(existing, merged.remindAt),
      updatedAt: now,
    });
    if (!updated) throw new CalendarError("日历条目不存在", 404);
    let updatedCount = 1;
    if (merged.repeat !== "none") {
      // 从当前 date 之后按新规则补到 horizon（不复制 done）；新行沿用当前行内容
      updatedCount += this.extendSeries({
        seriesId,
        anchorDate: currentDate,
        repeat: merged.repeat,
        fromDate: addCalendarDays(currentDate, 1),
        horizonDate: calendarHorizonDate(today, currentDate),
        template: updated,
        now,
      });
    }
    this.ensureHorizon(now);
    const item = this.deps.store.calendarGet(existing.id);
    if (!item) throw new CalendarError("日历条目不存在", 404);
    return { item: toCalendarItem(item), updated: updatedCount };
  }

  private updateStandalone(
    existing: CalendarRow,
    raw: Record<string, unknown>,
    scope: CalendarScope,
    now: number,
  ): { item: CalendarItem; updated: number } {
    const merged = mergeCalendarPatch(existing, raw);
    const today = localDateAt(now);
    // 非重复 → 重复：single 改 repeat 可接受；future 对「脱离系列但保留 repeat 展示」的行也重新开系列
    const startSeries =
      merged.repeat !== "none" &&
      (scope === "future" || existing.repeat === "none" || merged.repeat !== existing.repeat);

    if (startSeries && merged.date) {
      const anchorDate = merged.date;
      const seriesId = newCalendarSeriesId();
      const updatedRow = this.deps.store.calendarUpdate(existing.id, {
        ...writableFields(merged),
        seriesId,
        anchorDate,
        ...reminderStateFor(existing, merged.remindAt),
        updatedAt: now,
      });
      if (!updatedRow) throw new CalendarError("日历条目不存在", 404);
      const generated = this.extendSeries({
        seriesId,
        anchorDate,
        repeat: merged.repeat,
        fromDate: maxCalendarDate(addCalendarDays(anchorDate, 1), calendarGenerationStart(anchorDate, today)),
        horizonDate: calendarHorizonDate(today, anchorDate),
        template: updatedRow,
        now,
      });
      this.ensureHorizon(now);
      return { item: toCalendarItem(updatedRow), updated: 1 + generated };
    }

    const updatedRow = this.deps.store.calendarUpdate(existing.id, {
      ...writableFields(merged),
      seriesId: null,
      anchorDate: merged.repeat === "none" ? null : existing.anchorDate,
      ...reminderStateFor(existing, merged.remindAt),
      updatedAt: now,
    });
    if (!updatedRow) throw new CalendarError("日历条目不存在", 404);
    this.ensureHorizon(now);
    return { item: toCalendarItem(updatedRow), updated: 1 };
  }

  // ---------- 调度：到点 / 错过 / 早报 ----------

  /**
   * 到点检查（可由测试传固定 now）：
   * 1) 命中到期条件 → remindedAt=now、snoozeUntil=null；
   * 2) 超过 7 天的只标记不弹；missed（>2 分钟）只进 UI 批次；到点项进 UI 批次 + 聊天批次；
   * 3) UI 不在线时 UI 批次进 pendingUiBatches；聊天按 calendarChatMode 决定直接发固定文案 / 交给插件（45s 兜底）。
   */
  async tick(now = Date.now()): Promise<void> {
    this.ensureHorizon(now);
    const candidates = this.deps.store.calendarDue(now);
    if (candidates.length === 0) return;
    const onTime: CalendarItem[] = [];
    const missed: CalendarItem[] = [];
    const marked: string[] = [];
    this.deps.store.transaction(() => {
      for (const row of candidates) {
        const updated = this.deps.store.calendarUpdate(row.id, {
          remindedAt: now,
          snoozeUntil: null,
          updatedAt: now,
        });
        if (!updated) continue;
        marked.push(row.id);
        // missed 以「有效触发时间」为基准：正在稍后的按 snooze_until 算（到点仍按到点处理，
        // 这样 §4「snooze 后到点会再次触发聊天提醒」成立）；没在稍后时就是 remind_at 本身。
        const dueAt = row.snoozeUntil ?? row.remindAt ?? now;
        const overdue = now - dueAt;
        if (overdue > CALENDAR_MISSED_WINDOW_MS) continue; // 超过 7 天：只标记，不弹
        if (overdue > CALENDAR_MISSED_MS) missed.push(toCalendarItem(updated));
        else onTime.push(toCalendarItem(updated));
      }
    });
    if (marked.length === 0) return;
    this.deps.publish("calendar", { reason: "due" });
    const online = this.deps.uiOnline();
    if (onTime.length > 0) {
      if (online) this.emitUiBatch(false, now, onTime);
      else this.queueUiBatch(false, now, onTime);
    }
    if (missed.length > 0) {
      if (online) this.emitUiBatch(true, now, missed);
      else this.queueUiBatch(true, now, missed);
    }
    // 错过的不发聊天提醒；到点项按 chatId 分组（当前只有一个会话，仍按组发）
    if (onTime.length > 0) await this.dispatchDueChat(onTime);
  }

  /** 到点聊天提醒：按 prefs.calendarChatMode 决定不发 / 主机发固定文案 / 交给插件（带 45s 兜底）。 */
  private async dispatchDueChat(items: CalendarItem[]): Promise<void> {
    const mode = normalizeCalendarChatMode(this.deps.prefs().calendarChatMode);
    if (mode === "off") return;
    const target = this.deps.resolveChat();
    const groups = new Map<string, CalendarItem[]>();
    groups.set(target.chatId, items);
    const sends: Promise<unknown>[] = [];
    for (const [chatId, groupItems] of groups) {
      const fixedText = calendarFixedText(groupItems);
      if (mode === "ai" && target.isAi && this.deps.pluginOnline()) {
        // AI 模式 + 插件在线 + AI 会话：只发事件给插件，主机不直接发；45s 未 claim 才兜底
        const batchId = newBatchId();
        this.scheduleFallback(batchId, chatId, fixedText);
        const event: CalendarChatEvent = { batchId, kind: "due", chatId, items: groupItems, fixedText };
        this.deps.publish("calendar-chat", event);
        continue;
      }
      // fixed / 插件不在线 / 非 AI 会话：主机直接发固定文案
      sends.push(this.deps.sendFromDsh(fixedText, chatId));
    }
    await Promise.all(sends);
  }

  /**
   * 早报检查（可由测试传固定 now）：
   * 08:00（或 prefs.calendarMorningTime）≤ 本地时间 ≤ 12:00、当天未发过；
   * 普通早报：今天有未完成安排才发（calendarMorningEnabled，默认开）；
   * 节日/节气祝福：当天有节日/节气就发，即使没安排（calendarFestivalGreetings，默认开、独立）；
   * 两者同时有则合并成一条；都没内容时（若早报开）记 meta；12:00 后不补发。
   * AI 模式只看插件是否在线（不受 calendarChatMode 影响）。
   */
  async morningCheck(now = Date.now()): Promise<void> {
    const prefs = this.deps.prefs();
    const morningEnabled = prefs.calendarMorningEnabled !== false;
    const festivalEnabled = prefs.calendarFestivalGreetings !== false;
    if (!morningEnabled && !festivalEnabled) return;
    const morningTime = normalizeCalendarMorningTime(prefs.calendarMorningTime);
    const nowMinutes = localMinutesOfDay(now);
    const startMinutes = calendarTimeToMinutes(morningTime);
    if (nowMinutes < startMinutes || nowMinutes > CALENDAR_MORNING_DEADLINE_MINUTES) return;
    const today = localDateAt(now);
    if (this.deps.store.getMeta(CALENDAR_MORNING_META_KEY) === today) return;
    const rows = morningEnabled
      ? this.deps.store.calendarItemsOnDate(today).filter((row) => !row.done)
      : [];
    const festivals = festivalEnabled ? this.safeFestivalNames(today) : [];
    // 今天没内容也标记（早报开着时）：之后新增当天安排不再补发早报
    if (rows.length === 0 && festivals.length === 0) {
      if (morningEnabled) this.deps.store.setMeta(CALENDAR_MORNING_META_KEY, today);
      return;
    }
    this.deps.store.setMeta(CALENDAR_MORNING_META_KEY, today);
    const items = rows.map(toCalendarItem);
    const fixedText = calendarMorningText(items, festivals);
    const target = this.deps.resolveChat();
    if (this.deps.pluginOnline() && target.isAi) {
      const batchId = newBatchId();
      this.scheduleFallback(batchId, target.chatId, fixedText);
      const event: CalendarChatEvent = {
        batchId,
        kind: "morning",
        chatId: target.chatId,
        items,
        fixedText,
        date: today,
        ...(festivals.length > 0 ? { festivals } : {}),
      };
      this.deps.publish("calendar-chat", event);
      return;
    }
    await this.deps.sendFromDsh(fixedText, target.chatId);
  }

  // ---------- UI 批次 / AI 兜底 ----------

  /** /events 连上后由 host.setUiOnline(true) 调用：把离线期间攒下的 calendar-due 依次发出。 */
  flushPendingUiBatches(): number {
    const pending = this.pendingUiBatches.splice(0);
    for (const batch of pending) this.deps.publish("calendar-due", batch);
    return pending.length;
  }

  private emitUiBatch(missed: boolean, at: number, items: CalendarItem[]): void {
    const batch: CalendarUiBatch = { batchId: newBatchId(), missed, at, items };
    this.deps.publish("calendar-due", batch);
  }

  private queueUiBatch(missed: boolean, at: number, items: CalendarItem[]): void {
    const batch: CalendarUiBatch = { batchId: newBatchId(), missed, at, items };
    this.pendingUiBatches.push(batch);
    if (this.pendingUiBatches.length > CALENDAR_BATCH_QUEUE_LIMIT) this.pendingUiBatches.shift();
  }

  /** 插件认领 AI 批次：取消 45s 兜底；返回是否真的认领到（重复认领/已兜底为 false）。 */
  claim(batchId: unknown): boolean {
    const id = typeof batchId === "string" ? batchId.trim() : "";
    if (!id) return false;
    const entry = this.fallbacks.get(id);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.fallbacks.delete(id);
    return true;
  }

  private scheduleFallback(batchId: string, chatId: string, fixedText: string): void {
    const timer = setTimeout(() => {
      const entry = this.fallbacks.get(batchId);
      if (!entry) return;
      this.fallbacks.delete(batchId);
      Promise.resolve(this.deps.sendFromDsh(entry.fixedText, entry.chatId)).catch((error) => {
        this.deps.log("日历聊天提醒兜底发送失败: " + String(error));
      });
    }, CALENDAR_FALLBACK_MS);
    timer.unref?.();
    this.fallbacks.set(batchId, { timer, chatId, fixedText });
  }

  /** host.stop()/dispose()：清掉所有兜底定时器与待发批次。 */
  shutdown(): void {
    for (const entry of this.fallbacks.values()) clearTimeout(entry.timer);
    this.fallbacks.clear();
    this.pendingUiBatches.length = 0;
  }

  private notifyChange(reason: CalendarChangeReason, id: string): void {
    this.deps.publish("calendar", { reason, id });
    this.deps.broadcastRefresh();
  }
}

function buildOccurrenceRow(
  date: string,
  template: CalendarRow,
  seriesId: string,
  anchorDate: string,
  repeat: CalendarRepeat,
  now: number,
): CalendarRow {
  return {
    id: newCalendarItemId(),
    seriesId,
    kind: template.kind,
    title: template.title,
    note: template.note,
    date,
    startTime: template.startTime,
    endTime: template.endTime,
    remindBefore: template.remindBefore,
    remindAt: computeCalendarRemindAt({
      kind: template.kind,
      date,
      startTime: template.startTime,
      remindBefore: template.remindBefore,
    }),
    repeat,
    anchorDate,
    done: false,
    doneAt: null,
    remindedAt: null,
    snoozeUntil: null,
    author: template.author,
    createdAt: now,
    updatedAt: now,
  };
}
