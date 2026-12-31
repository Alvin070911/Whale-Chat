import type { CalendarDayInfo, CalendarFestivalKind, CalendarItem, CalendarKind, CalendarRepeat } from "./types";

/** 日历/任务/提醒共用的小工具：日期计算、展示文案、徽标。纯函数，方便单测与复用。 */

export const KIND_LABEL: Record<CalendarKind, string> = {
  event: "日程",
  task: "任务",
  reminder: "提醒",
};

export const REPEAT_LABEL: Record<CalendarRepeat, string> = {
  none: "不重复",
  daily: "每天",
  weekly: "每周",
  monthly: "每月",
};

/** 提前提醒下拉可选项（提醒类型不支持提前，固定到点） */
export const REMIND_OPTIONS: { value: number; label: string }[] = [
  { value: -1, label: "不提醒" },
  { value: 0, label: "到点提醒" },
  { value: 5, label: "提前 5 分钟" },
  { value: 10, label: "提前 10 分钟" },
  { value: 15, label: "提前 15 分钟" },
  { value: 30, label: "提前 30 分钟" },
];

export const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];

const pad2 = (value: number) => String(value).padStart(2, "0");

export function toDateStr(date: Date): string {
  return date.getFullYear() + "-" + pad2(date.getMonth() + 1) + "-" + pad2(date.getDate());
}

export function todayStr(): string {
  return toDateStr(new Date());
}

export function isValidDateStr(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && parseDateStr(value) !== null;
}

export function isValidTimeStr(value: unknown): value is string {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

/** 本地时区的 YYYY-MM-DD → 当天 0 点；非法返回 null。 */
export function parseDateStr(date: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return null;
  const parsed = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (Number.isNaN(parsed.getTime())) return null;
  // 2 月 31 日这种会被 Date 自动进位，校验回来
  if (toDateStr(parsed) !== date) return null;
  return parsed;
}

export function addDaysStr(date: string, days: number): string {
  const parsed = parseDateStr(date);
  if (!parsed) return date;
  parsed.setDate(parsed.getDate() + days);
  return toDateStr(parsed);
}

/** 2026-12-26 → 2026年12月26日 */
export function formatDateCN(date: string): string {
  const parsed = parseDateStr(date);
  if (!parsed) return date;
  return parsed.getFullYear() + "年" + (parsed.getMonth() + 1) + "月" + parsed.getDate() + "日";
}

/** 2026-12-26 → 周六 */
export function weekdayCN(date: string): string {
  const parsed = parseDateStr(date);
  if (!parsed) return "";
  return "周" + "日一二三四五六"[parsed.getDay()];
}

/** 列表里的短日期：今天/明天/后天/12月27日 周日 */
export function shortDayLabel(date: string, today = todayStr()): string {
  if (date === today) return "今天";
  if (date === addDaysStr(today, 1)) return "明天";
  if (date === addDaysStr(today, 2)) return "后天";
  const parsed = parseDateStr(date);
  if (!parsed) return date;
  return parsed.getMonth() + 1 + "月" + parsed.getDate() + "日 " + weekdayCN(date);
}

export function monthOf(date: string): { year: number; month: number } {
  const parsed = parseDateStr(date) ?? new Date();
  return { year: parsed.getFullYear(), month: parsed.getMonth() + 1 };
}

export function shiftMonth(year: number, month: number, delta: number): { year: number; month: number } {
  const total = year * 12 + (month - 1) + delta;
  return { year: Math.floor(total / 12), month: ((total % 12) + 12) % 12 + 1 };
}

export function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

export function monthLabel(year: number, month: number): string {
  return year + "年" + month + "月";
}

export interface MonthCell {
  date: string;
  inMonth: boolean;
}

/** 月历格子：周一起始，补齐上下月；6 周或 5 周自适应。 */
export function buildMonthCells(year: number, month: number): MonthCell[] {
  const first = new Date(year, month - 1, 1);
  // getDay(): 0=周日…6=周六；转成周一为 0
  const offset = (first.getDay() + 6) % 7;
  const total = Math.ceil((offset + daysInMonth(year, month)) / 7) * 7;
  const cells: MonthCell[] = [];
  for (let index = 0; index < total; index += 1) {
    const day = new Date(year, month - 1, 1 - offset + index);
    cells.push({ date: toDateStr(day), inMonth: day.getMonth() === month - 1 });
  }
  return cells;
}

/** 与主机一致的排序：date ASC、startTime ASC（空最后）、createdAt ASC。 */
export function sortCalendarItems(items: CalendarItem[]): CalendarItem[] {
  return [...items].sort((a, b) => {
    const dateA = a.date ?? "9999-12-31";
    const dateB = b.date ?? "9999-12-31";
    if (dateA !== dateB) return dateA < dateB ? -1 : 1;
    const timeA = a.startTime ?? "99:99";
    const timeB = b.startTime ?? "99:99";
    if (timeA !== timeB) return timeA < timeB ? -1 : 1;
    return a.createdAt - b.createdAt;
  });
}

/** 卡片上的时间文案：日程 start–end；任务 截止 HH:mm；提醒 HH:mm。 */
export function itemTimeLabel(item: CalendarItem): string {
  if (item.kind === "event") {
    if (!item.startTime) return "";
    return item.endTime ? item.startTime + "–" + item.endTime : item.startTime;
  }
  if (item.kind === "task") return item.startTime ? "截止 " + item.startTime : "";
  return item.startTime ?? "";
}

/**
 * 是否已错过：未完成且（日期已过；或就是今天、有效触发时间已过去超过 2 分钟）。
 * 与 host 一致：有效触发时间 dueAt = snoozeUntil ?? remindAt（稍后 5/10 分钟到点后再触发时按 snooze 时间算，
 * 不能拿旧的 remindAt 误判成错过）；正在稍后等待中的不标错过。CALENDAR_MISSED_MS=120000。
 */
export function isItemMissed(item: CalendarItem, now = Date.now(), today = todayStr()): boolean {
  if (item.done || !item.date) return false;
  if (item.snoozeUntil && item.snoozeUntil > now) return false;
  if (item.date < today) return true;
  if (item.date > today) return false;
  const dueAt = item.snoozeUntil ?? item.remindAt;
  return !!dueAt && dueAt < now - 120_000;
}

/** 左栏「接下来」里的错过/过期未完成：最近 7 天（正在稍后等待中的不算）。 */
export function isOverdueItem(item: CalendarItem, now = Date.now(), today = todayStr()): boolean {
  if (item.done || !item.date) return false;
  if (item.snoozeUntil && item.snoozeUntil > now) return false;
  if (item.date < today) return item.date >= addDaysStr(today, -7);
  if (item.date === today) return isItemMissed(item, now, today);
  return false;
}

export interface ItemBadge {
  label: string;
  className: string;
  /** 「大肥鱼」作者徽标前加小鲸鱼 */
  whale?: boolean;
}

/** 卡片上的徽标：重复 / 提前 / 稍后 / 已错过 / 作者。 */
export function itemBadges(item: CalendarItem, now = Date.now(), today = todayStr()): ItemBadge[] {
  const badges: ItemBadge[] = [];
  if (item.repeat !== "none") {
    badges.push({ label: REPEAT_LABEL[item.repeat] ?? item.repeat, className: "repeat" });
  }
  if (item.kind !== "reminder" && item.remindBefore >= 0) {
    badges.push({
      label: item.remindBefore === 0 ? "到点提醒" : "提前 " + item.remindBefore + " 分钟",
      className: "remind",
    });
  }
  if (item.snoozeUntil && item.snoozeUntil > now) {
    const until = new Date(item.snoozeUntil);
    badges.push({ label: "稍后至 " + pad2(until.getHours()) + ":" + pad2(until.getMinutes()), className: "snooze" });
  }
  if (isItemMissed(item, now, today)) badges.push({ label: "已错过", className: "missed" });
  if (item.author === "dsh") badges.push({ label: "大肥鱼", className: "author", whale: true });
  else if (item.author === "mobile") badges.push({ label: "手机", className: "author" });
  return badges;
}

/** 提醒批次的一行摘要（应用内弹窗 / 系统通知共用）。 */
export function reminderBatchSummary(items: CalendarItem[]): string {
  return items
    .map((item) => {
      const kind = KIND_LABEL[item.kind] ?? "提醒";
      const time = item.startTime ? " " + item.startTime : "";
      return kind + "：" + item.title + time;
    })
    .join("；");
}

// ---------- 节日 / 节气 / 休班（v1.4） ----------

export type CalendarFestival = CalendarDayInfo["festivals"][number];
export type CalendarHolidayKind = "rest" | "work";

/** 展示优先级：法定 > 传统 > 节气 > 公历（与主机 days 的排序一致，前端再兜底一次）。 */
export const FESTIVAL_KIND_ORDER: Record<CalendarFestivalKind, number> = {
  statutory: 0,
  traditional: 1,
  solarTerm: 2,
  gregorian: 3,
};

export const FESTIVAL_KIND_LABEL: Record<CalendarFestivalKind, string> = {
  statutory: "法定节假日",
  traditional: "传统节日",
  solarTerm: "节气",
  gregorian: "公历节日",
};

const normalizeFestivalKind = (kind: unknown): CalendarFestivalKind =>
  typeof kind === "string" && Object.prototype.hasOwnProperty.call(FESTIVAL_KIND_ORDER, kind)
    ? (kind as CalendarFestivalKind)
    : "gregorian";

/**
 * 把一天的节日/节气整理成展示顺序：去空、按名字去重（保留优先级更高的 kind）、按展示优先级稳定排序。
 * 主机返回的 festivals 已按优先级排好；这里容错旧数据/空值，也保证前端展示顺序稳定。
 */
export function sortFestivals(festivals: CalendarDayInfo["festivals"] | null | undefined): CalendarFestival[] {
  const list = Array.isArray(festivals) ? festivals : [];
  const byName = new Map<string, CalendarFestival>();
  for (const raw of list) {
    if (!raw || typeof raw.name !== "string") continue;
    const name = raw.name.trim();
    if (!name) continue;
    const kind = normalizeFestivalKind(raw.kind);
    const existing = byName.get(name);
    if (!existing || FESTIVAL_KIND_ORDER[kind] < FESTIVAL_KIND_ORDER[existing.kind]) {
      byName.set(name, { name, kind });
    }
  }
  return [...byName.values()].sort((a, b) => FESTIVAL_KIND_ORDER[a.kind] - FESTIVAL_KIND_ORDER[b.kind]);
}

export interface HolidayBadge {
  kind: CalendarHolidayKind;
  /** 角标/标签上的字：休息日=休，调休上班=班 */
  label: "休" | "班";
  /** 悬停说明：如「春节：放假」/「春节：调休上班」 */
  title: string;
}

/** 某天的休/班角标；没有官方休/班安排时返回 null。 */
export function holidayBadge(day: CalendarDayInfo | null | undefined): HolidayBadge | null {
  if (!day) return null;
  const kind: CalendarHolidayKind | null = day.holiday === "rest" || day.holiday === "work" ? day.holiday : null;
  if (!kind) return null;
  const holidayName = typeof day.holidayName === "string" ? day.holidayName.trim() : "";
  const label = kind === "rest" ? "休" : "班";
  const stateText = kind === "rest" ? "放假" : "调休上班";
  return { kind, label, title: holidayName ? holidayName + "：" + stateText : stateText };
}

/**
 * 月历格子的主标签（只显示优先级最高的一个）：法定/传统 > 节气 > 公历。
 * 正常情况下取 festivals[0]；假期里没有节日/节气的日子（如春节假期中间几天、调休上班日）用官方假期名兜底。
 */
export function primaryFestival(day: CalendarDayInfo | null | undefined): CalendarFestival | null {
  if (!day) return null;
  const festivals = sortFestivals(day.festivals);
  if (festivals.length > 0) return festivals[0];
  const holidayName = typeof day.holidayName === "string" ? day.holidayName.trim() : "";
  if (!holidayName) return null;
  // 官方假期名（春节/国庆节…）按法定节日颜色显示，和假期里正日子的同名标签保持一致
  return { name: holidayName, kind: "statutory" };
}

/** 某天所有节日/节气的名字（已按优先级去重排序），用于悬停提示/无障碍文案。 */
export function festivalNames(day: CalendarDayInfo | null | undefined): string[] {
  return sortFestivals(day?.festivals).map((festival) => festival.name);
}

/** 官方假期名的展示标签：休息日「春节假期」、调休上班日「春节调休」；没有假期名时返回空。 */
export function holidayNameLabel(day: CalendarDayInfo | null | undefined): string {
  if (!day) return "";
  const holidayName = typeof day.holidayName === "string" ? day.holidayName.trim() : "";
  if (!holidayName) return "";
  if (day.holiday === "rest") return holidayName + "假期";
  if (day.holiday === "work") return holidayName + "调休";
  return holidayName;
}

/**
 * 选中日标题区要单独展示的官方假期安排：当节日没有覆盖同名假期时返回带「假期/调休」的标签。
 * 例：除夕当天（festivals=除夕, holidayName=春节）→「春节假期」；
 * 正日子的春节/清明/端午/中秋（官方名可能带「节」后缀）不重复展示。
 */
export function extraHolidayName(day: CalendarDayInfo | null | undefined): string {
  if (!day) return "";
  const holidayName = typeof day.holidayName === "string" ? day.holidayName.trim() : "";
  if (!holidayName) return "";
  const names = festivalNames(day);
  if (names.includes(holidayName)) return "";
  // 官方名带「节」后缀（清明节/端午节/中秋节）与节日名（清明/端午/中秋）视为同一个，不重复展示
  const stripped = holidayName.endsWith("节") ? holidayName.slice(0, -1) : holidayName;
  if (names.includes(stripped)) return "";
  return holidayNameLabel(day);
}

/** 一天日历内容的紧凑摘要（悬停提示用）：节日名 + 官方假期安排 + 休/班。 */
export function dayInfoSummary(day: CalendarDayInfo | null | undefined): string {
  if (!day) return "";
  const parts: string[] = [];
  const names = festivalNames(day);
  if (names.length > 0) parts.push(names.join("、"));
  const extraHoliday = extraHolidayName(day);
  if (extraHoliday) parts.push(extraHoliday);
  const badge = holidayBadge(day);
  if (badge) parts.push(badge.label);
  return parts.join(" · ");
}
