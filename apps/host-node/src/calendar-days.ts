/**
 * 日历节日 / 节气数据层（v1.4 契约 3.1）。
 *
 * 数据来源（均为公开数据，不包含任何聊天内容）：
 * - 法定节假日 + 调休：holiday-cn（MIT，https://github.com/NateScarlet/holiday-cn），
 *   内置 2024–2027 年数据（assets/calendar/holidays-YYYY.json），运行时自动更新当前/下一年到本地缓存。
 * - 农历节日 / 24 节气：chinese-days（MIT，https://github.com/vsme/chinese-days）。
 * - 常见公历节日（含母亲节 / 父亲节 / 感恩节）：本文件自建规则。
 *
 * 展示语义：
 * - CalendarDayInfo.festivals 按 法定节日(statutory) > 传统节日(traditional) > 24 节气(solarTerm) > 常见公历节日(gregorian)
 *   排序并按名称去重，重复时保留优先级更高的 kind。
 * - 法定节日只放在真正的节日当天（元旦 1/1、春节 正月初一、清明节气当天、劳动节 5/1、
 *   端午 五月初五、中秋 八月十五、国庆节 10/1）；假期里的其它天不产生法定节日条目。
 * - holiday / holidayName 仍覆盖 holiday-cn 里的每一个休/班日（调休上班日也带 holidayName）。
 * - 清明 = 传统 + 节气 + 法定（保留 statutory）；冬至 = 传统 + 节气（保留 traditional）。
 *
 * 自动更新策略：
 * - load()：同步载入内置数据与持久化缓存，然后（autoRefresh 开启时）启动一次刷新 + 每日定时刷新。
 * - refresh()：拉取当前年与下一年的 holiday-cn JSON（raw.githubusercontent.com 失败回退 cdn.jsdelivr.net），
 *   严格校验 schema 后合并进缓存并落盘；失败保留旧缓存 / 内置数据，lastError 记录原因，不回滚旧数据。
 * - 测试可注入 fetch / now / store / log；未显式注入 fetch 的 vitest 环境默认不自动联网。
 * - 所有日期均为 YYYY-MM-DD 的公历日历日（中国大陆语义，与 host 本地日历一致）。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import chineseDays from "chinese-days";
import { CalendarError } from "./calendar.js";

const { getLunarFestivals, getSolarTerms } = chineseDays;

// ============================================================================
// 类型
// ============================================================================

export type CalendarFestivalKind = "statutory" | "traditional" | "solarTerm" | "gregorian";
export type HolidayDayType = "rest" | "work";

export interface CalendarFestival {
  name: string;
  kind: CalendarFestivalKind;
}

export interface CalendarDayInfo {
  date: string;
  /** 法定节假日放假 / 调休上班（来自 holiday-cn；普通周末与工作日不带）。 */
  holiday?: HolidayDayType;
  /** 官方数据里的假期名（如 春节、清明节；调休上班日也带）。 */
  holidayName?: string;
  /** 按展示优先级排序并去重；没有节日/节气时为空数组。 */
  festivals: CalendarFestival[];
}

export interface HolidayInfo {
  /** 最近一次成功联网刷新的毫秒时间；从未联网刷新过（仅内置/缓存）为 0。 */
  updatedAt: number;
  /** 当前可用的 holiday-cn 年份（内置 + 缓存），升序。 */
  years: number[];
  /** 可读的数据来源，如 内置数据 / 本地缓存 / raw.githubusercontent.com / cdn.jsdelivr.net。 */
  sources: string[];
  /** 最近一次更新失败的原因（成功或从未失败时不出现）。 */
  lastError?: string;
}

export interface HolidayCnDay {
  name: string;
  date: string;
  isOffDay: boolean;
}

export interface HolidayCnYear {
  year: number;
  papers: string[];
  days: HolidayCnDay[];
}

/** 落盘缓存的结构（store 可存 JSON 字符串或对象；version 固定 1）。 */
export interface HolidayCacheSnapshot {
  version: 1;
  updatedAt: number;
  /** 最近一次成功拉取所用的网络来源 host（raw.githubusercontent.com / cdn.jsdelivr.net）。 */
  sources: string[];
  /** 年份（字符串键）→ 已校验的 holiday-cn 文档。 */
  years: Record<string, HolidayCnYear>;
  lastError?: string;
}

/** 持久化注入点：host 可接 MessageStore meta，或使用默认文件存储。 */
export interface HolidayStore {
  load(): HolidayCacheSnapshot | string | null | undefined;
  save(snapshot: HolidayCacheSnapshot): void;
}

export interface HolidayCalendarOptions {
  /** 注入 fetch（默认 globalThis.fetch；传 null 可禁用联网）。测试传假 fetch。 */
  fetch?: typeof fetch | null;
  /** 注入当前时间（毫秒），默认 Date.now。 */
  now?: () => number;
  /** 注入持久化；默认在 dataDir 下读写 calendar-holidays-cache.json；未给 dataDir 时仅内存。 */
  store?: HolidayStore | null;
  /** 数据目录（仅当 store 未提供时用于默认文件缓存；host 传 paths.root）。 */
  dataDir?: string;
  /** 内置 holiday-cn 数据目录；默认自动解析 assets/calendar（可用 WHALE_CALENDAR_DIR 覆盖）。 */
  assetsDir?: string;
  /** 日志输出，默认静默。 */
  log?: (message: string) => void;
  /** 是否启用自动更新（启动刷新 + 每日定时）。默认：生产开启；未注入 fetch 的测试环境关闭。 */
  autoRefresh?: boolean;
  /** 自动更新间隔（毫秒），默认 24 小时；<=0 不设定时器（load 仍会刷新一次）。 */
  updateIntervalMs?: number;
  /** 单次网络请求超时（毫秒），默认 8000。 */
  fetchTimeoutMs?: number;
  /** 主源失败时是否回退 jsDelivr 镜像，默认 true。 */
  useMirror?: boolean;
}

export interface HolidayCalendar {
  /** 加载内置数据 + 持久化缓存；autoRefresh 开启时再触发一次刷新并启动每日定时。可安全重复调用。 */
  load(): Promise<HolidayInfo>;
  /** 强制检查当前/下一年数据（忽略“刚更新过”）；失败不抛异常，结果体现在 info().lastError。 */
  refresh(): Promise<HolidayInfo>;
  /** 当前数据状态（每次返回新对象）。 */
  info(): HolidayInfo;
  /** [from, to] 区间内每一天的信息（升序；无内容的日期 festivals 为空数组）。 */
  days(from: string, to: string): CalendarDayInfo[];
  /** 单日信息；没有节日/假期也返回 { date, festivals: [] }。 */
  day(date: string): CalendarDayInfo;
  /** 单日节日/节气名称（按展示优先级）。 */
  festivalNames(date: string): string[];
  /** 停止自动更新定时器（host shutdown 时调用）。 */
  close(): void;
}

// ============================================================================
// 常量
// ============================================================================

export const FESTIVAL_KIND_PRIORITY: Record<CalendarFestivalKind, number> = {
  statutory: 0,
  traditional: 1,
  solarTerm: 2,
  gregorian: 3,
};

/** 内置 holiday-cn 年份（assets/calendar/holidays-YYYY.json）。 */
export const HOLIDAY_BUILTIN_YEARS: readonly number[] = [2024, 2025, 2026, 2027];
export const HOLIDAY_UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const HOLIDAY_FETCH_TIMEOUT_MS = 8000;
export const HOLIDAY_CACHE_FILENAME = "calendar-holidays-cache.json";
export const HOLIDAY_CACHE_VERSION = 1 as const;
export const HOLIDAY_SOURCE_BUILTIN = "内置数据";
export const HOLIDAY_SOURCE_CACHE = "本地缓存";
export const HOLIDAY_REMOTE_HOST_RAW = "raw.githubusercontent.com";
export const HOLIDAY_REMOTE_HOST_MIRROR = "cdn.jsdelivr.net";
export const HOLIDAY_RAW_BASE = "https://raw.githubusercontent.com/NateScarlet/holiday-cn/master";
export const HOLIDAY_MIRROR_BASE = "https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master";
/** days() 单次最大区间天数（含两端），防止异常大区间拖垮进程。 */
export const HOLIDAY_MAX_RANGE_DAYS = 3660;
/** holiday-cn JSON 响应体上限（官方文件约 4–5 KB）。 */
const MAX_HOLIDAY_JSON_BYTES = 512 * 1024;
/** chinese-days 农历年表覆盖 1900–2100；超出范围只算公历节日。 */
const LUNAR_MIN_YEAR = 1900;
const LUNAR_MAX_YEAR = 2100;

/**
 * 法定节日：只有这些名字在真正的节日当天由普通条目升级为 statutory。
 * 春节/端午/中秋按其农历日期，清明按节气当天，元旦/劳动节/国庆节按公历日期。
 */
export const STATUTORY_FESTIVAL_NAMES: readonly string[] = [
  "元旦",
  "春节",
  "清明",
  "劳动节",
  "端午",
  "中秋",
  "国庆节",
];
const STATUTORY_NAME_SET = new Set<string>(STATUTORY_FESTIVAL_NAMES);

/** chinese-days 的农历节日原名 → 展示名（按契约传统节日列表；小年取腊月二十三）。 */
const TRADITIONAL_NAME_MAP: Record<string, string> = {
  "除夕": "除夕",
  "春节": "春节",
  "元宵节": "元宵",
  "春龙节": "龙抬头",
  "端午节": "端午",
  "乞巧节": "七夕",
  "中元(鬼)节": "中元",
  "中秋节": "中秋",
  "重阳节": "重阳",
  "腊八节": "腊八",
  "官家送灶": "小年",
};

/** 既是节气又是传统节日的名称：额外产出 traditional 条目，按优先级去重。 */
const TRADITIONAL_SOLAR_TERMS = new Set<string>(["清明", "冬至"]);

/** 常见公历节日（固定月日）；母亲节/父亲节/感恩节按星期计算。 */
const GREGORIAN_FIXED: ReadonlyArray<readonly [number, number, string]> = [
  [1, 1, "元旦"],
  [2, 14, "情人节"],
  [3, 8, "妇女节"],
  [3, 12, "植树节"],
  [4, 1, "愚人节"],
  [5, 1, "劳动节"],
  [5, 4, "青年节"],
  [6, 1, "儿童节"],
  [7, 1, "建党节"],
  [8, 1, "建军节"],
  [9, 10, "教师节"],
  [10, 1, "国庆节"],
  [10, 31, "万圣节"],
  [12, 24, "平安夜"],
  [12, 25, "圣诞节"],
];

// ============================================================================
// 日期工具（纯公历日，全部走 UTC，避免时区/夏令时影响）
// ============================================================================

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** 校验并归一 YYYY-MM-DD 公历日期；非法返回 null。 */
export function normalizeHolidayDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = DATE_PATTERN.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1) return null;
  if (day > daysInMonth(year, month)) return null;
  return year + "-" + pad2(month) + "-" + pad2(day);
}

export function isValidHolidayDate(value: unknown): value is string {
  return normalizeHolidayDate(value) !== null;
}

function formatUtcDate(year: number, month: number, day: number): string {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() + "-" + pad2(date.getUTCMonth() + 1) + "-" + pad2(date.getUTCDate());
}

function dateToUtcMs(date: string): number {
  const match = DATE_PATTERN.exec(date);
  if (!match) throw new CalendarError("日期格式应为 YYYY-MM-DD");
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function addCalendarDays(date: string, days: number): string {
  return formatUtcDateFromMs(dateToUtcMs(date) + days * DAY_MS);
}

function formatUtcDateFromMs(ms: number): string {
  const date = new Date(ms);
  return date.getUTCFullYear() + "-" + pad2(date.getUTCMonth() + 1) + "-" + pad2(date.getUTCDate());
}

function calendarDaySpan(from: string, to: string): number {
  return Math.round((dateToUtcMs(to) - dateToUtcMs(from)) / DAY_MS);
}

function requireCalendarDate(value: unknown, label = "日期"): string {
  const normalized = normalizeHolidayDate(value);
  if (!normalized) throw new CalendarError(label + "格式应为 YYYY-MM-DD");
  return normalized;
}

/** 某月第 n 个星期几（weekday: 0=周日 … 6=周六）的日号。 */
function nthWeekdayOfMonth(year: number, month: number, weekday: number, nth: number): number {
  const firstWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const firstDay = 1 + ((weekday - firstWeekday + 7) % 7);
  return firstDay + (nth - 1) * 7;
}

/** 某年的常见公历节日（日期 → 名称）；包含按星期计算的母亲节/父亲节/感恩节。 */
export function gregorianFestivalsForYear(year: number): Array<{ date: string; name: string }> {
  const out: Array<{ date: string; name: string }> = [];
  for (const [month, day, name] of GREGORIAN_FIXED) {
    if (day <= daysInMonth(year, month)) out.push({ date: formatUtcDate(year, month, day), name });
  }
  // 母亲节：5 月第 2 个星期日；父亲节：6 月第 3 个星期日；感恩节：11 月第 4 个星期四。
  out.push({ date: formatUtcDate(year, 5, nthWeekdayOfMonth(year, 5, 0, 2)), name: "母亲节" });
  out.push({ date: formatUtcDate(year, 6, nthWeekdayOfMonth(year, 6, 0, 3)), name: "父亲节" });
  out.push({ date: formatUtcDate(year, 11, nthWeekdayOfMonth(year, 11, 4, 4)), name: "感恩节" });
  return out;
}

// ============================================================================
// holiday-cn 数据校验（严格 schema）
// ============================================================================

export type HolidayCnParseResult = { ok: true; value: HolidayCnYear } | { ok: false; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failHolidayCn(error: string): HolidayCnParseResult {
  return { ok: false, error };
}

/**
 * 严格校验 holiday-cn 年度 JSON：{ year, papers: string[], days: [{name,date,isOffDay}] }。
 * 额外要求：year 与期望一致、日期合法且属于该年、日期不重复、days 非空（防止空响应覆盖旧数据）。
 */
export function parseHolidayCnYear(raw: unknown, expectedYear?: number): HolidayCnParseResult {
  let value: unknown = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value.replace(/^\uFEFF/, ""));
    } catch (error) {
      return failHolidayCn("JSON 解析失败：" + errorText(error));
    }
  }
  if (!isPlainObject(value)) return failHolidayCn("根节点应为对象");
  const year = value.year;
  if (typeof year !== "number" || !Number.isInteger(year) || year < 2000 || year > 2100) {
    return failHolidayCn("year 应为 2000–2100 的整数");
  }
  if (expectedYear !== undefined && year !== expectedYear) {
    return failHolidayCn("year 应为 " + expectedYear + "，实际为 " + year);
  }
  if (!Array.isArray(value.papers) || !value.papers.every((item) => typeof item === "string")) {
    return failHolidayCn("papers 应为字符串数组");
  }
  if (!Array.isArray(value.days)) return failHolidayCn("days 应为数组");
  if (value.days.length === 0) return failHolidayCn("days 为空");
  if (value.days.length > 400) return failHolidayCn("days 数量异常（>400）");
  const seen = new Set<string>();
  const days: HolidayCnDay[] = [];
  for (let index = 0; index < value.days.length; index += 1) {
    const item: unknown = value.days[index];
    if (!isPlainObject(item)) return failHolidayCn("days[" + index + "] 应为对象");
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!name) return failHolidayCn("days[" + index + "].name 应为非空字符串");
    if (name.length > 60) return failHolidayCn("days[" + index + "].name 过长");
    const date = normalizeHolidayDate(item.date);
    if (!date) return failHolidayCn("days[" + index + "].date 应为合法 YYYY-MM-DD");
    if (Number(date.slice(0, 4)) !== year) {
      return failHolidayCn("days[" + index + "].date 不属于 " + year + " 年");
    }
    if (typeof item.isOffDay !== "boolean") {
      return failHolidayCn("days[" + index + "].isOffDay 应为布尔值");
    }
    if (seen.has(date)) return failHolidayCn("days 中日期重复：" + date);
    seen.add(date);
    days.push({ name, date, isOffDay: item.isOffDay });
  }
  days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return { ok: true, value: { year, papers: [...value.papers], days } };
}

// ============================================================================
// 内置资源 / 持久化
// ============================================================================

/** 内置 holiday-cn 数据目录：WHALE_CALENDAR_DIR > 打包后同级 calendar/ > 源码 assets/calendar。 */
export function resolveCalendarAssetsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    (process.env.WHALE_CALENDAR_DIR ?? "").trim(),
    path.join(here, "calendar"),
    path.join(here, "..", "assets", "calendar"),
    path.join(here, "..", "..", "assets", "calendar"),
  ].filter((item) => item.length > 0);
  for (const dir of candidates) {
    try {
      if (readdirSync(dir).some((name) => /^holidays-\d{4}\.json$/.test(name))) return dir;
    } catch {
      // 目录不存在继续找下一个
    }
  }
  return path.join(here, "..", "assets", "calendar");
}

export function holidayCachePath(dataDir: string): string {
  return path.join(dataDir, HOLIDAY_CACHE_FILENAME);
}

/** 默认文件缓存存储：先写临时文件再 rename，避免中途失败写坏旧缓存。 */
export function createFileHolidayStore(filePath: string): HolidayStore {
  return {
    load(): HolidayCacheSnapshot | string | null {
      try {
        if (!existsSync(filePath)) return null;
        return readFileSync(filePath, "utf8");
      } catch {
        return null;
      }
    },
    save(snapshot: HolidayCacheSnapshot): void {
      mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = filePath + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2);
      writeFileSync(tmp, JSON.stringify(snapshot, null, 2), "utf8");
      renameSync(tmp, filePath);
    },
  };
}

function loadBuiltinYears(assetsDir: string, log: (message: string) => void): Map<number, HolidayCnYear> {
  const out = new Map<number, HolidayCnYear>();
  let files: string[];
  try {
    files = readdirSync(assetsDir);
  } catch (error) {
    log("节假日内置数据目录不可读：" + assetsDir + "（" + errorText(error) + "）");
    return out;
  }
  for (const file of files) {
    const matched = /^holidays-(\d{4})\.json$/.exec(file);
    if (!matched) continue;
    const expectedYear = Number(matched[1]);
    try {
      const raw = readFileSync(path.join(assetsDir, file), "utf8");
      const parsed = parseHolidayCnYear(raw, expectedYear);
      if (parsed.ok) out.set(expectedYear, parsed.value);
      else log("内置节假日数据 " + file + " 校验失败：" + parsed.error);
    } catch (error) {
      log("读取内置节假日数据 " + file + " 失败：" + errorText(error));
    }
  }
  return out;
}

interface LoadedCache {
  updatedAt: number;
  sources: string[];
  years: Map<number, HolidayCnYear>;
  lastError?: string;
}

function normalizeCache(raw: unknown, log: (message: string) => void): LoadedCache | null {
  let value: unknown = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!isPlainObject(value)) return null;
  if (value.version !== HOLIDAY_CACHE_VERSION) return null;
  const updatedAt =
    typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) && value.updatedAt >= 0
      ? Math.floor(value.updatedAt)
      : 0;
  const sources = Array.isArray(value.sources)
    ? value.sources.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
  const years = new Map<number, HolidayCnYear>();
  if (isPlainObject(value.years)) {
    for (const [key, doc] of Object.entries(value.years)) {
      if (!/^\d{4}$/.test(key)) continue;
      const expectedYear = Number(key);
      const parsed = parseHolidayCnYear(doc, expectedYear);
      if (parsed.ok) years.set(expectedYear, parsed.value);
      else log("缓存节假日数据 " + key + " 校验失败，已忽略：" + parsed.error);
    }
  }
  if (years.size === 0) return null;
  const lastError = typeof value.lastError === "string" && value.lastError.trim() ? value.lastError.trim() : undefined;
  return { updatedAt, sources, years, ...(lastError ? { lastError } : {}) };
}

// ============================================================================
// 节日 / 节气计算（按年缓存）
// ============================================================================

interface YearFestivals {
  /** 日期 → 已排序去重的 festivals。 */
  byDate: Map<string, CalendarFestival[]>;
}

function addRawFestival(
  raw: Map<string, CalendarFestival[]>,
  date: string,
  name: string,
  kind: CalendarFestivalKind,
): void {
  const normalized = normalizeHolidayDate(date);
  if (!normalized || !name) return;
  let list = raw.get(normalized);
  if (!list) {
    list = [];
    raw.set(normalized, list);
  }
  list.push({ name, kind });
}

/** 生成某年的节日表：传统 + 节气 + 公历，升级法定节日，再按优先级排序去重。 */
function computeYearFestivals(year: number, log: (message: string) => void): YearFestivals {
  const raw = new Map<string, CalendarFestival[]>();
  if (year >= LUNAR_MIN_YEAR && year <= LUNAR_MAX_YEAR) {
    try {
      const lunarFestivals = getLunarFestivals(year + "-01-01", year + "-12-31");
      for (const item of lunarFestivals) {
        const names = new Set<string>();
        for (const rawName of item.name) {
          const mapped = TRADITIONAL_NAME_MAP[rawName];
          if (mapped) names.add(mapped);
        }
        for (const name of names) addRawFestival(raw, item.date, name, "traditional");
      }
    } catch (error) {
      log("计算 " + year + " 年农历节日失败：" + errorText(error));
    }
    try {
      const terms = getSolarTerms(year + "-01-01", year + "-12-31");
      for (const term of terms) {
        if (TRADITIONAL_SOLAR_TERMS.has(term.name)) {
          addRawFestival(raw, term.date, term.name, "traditional");
        }
        addRawFestival(raw, term.date, term.name, "solarTerm");
      }
    } catch (error) {
      log("计算 " + year + " 年节气失败：" + errorText(error));
    }
  }
  for (const item of gregorianFestivalsForYear(year)) {
    addRawFestival(raw, item.date, item.name, "gregorian");
  }

  const byDate = new Map<string, CalendarFestival[]>();
  for (const [date, entries] of raw) {
    // 1) 法定节日只在真正的节日当天升级 kind；2) 稳定按优先级排序；3) 同名去重保留靠前（高优先级）的。
    const upgraded = entries.map((entry) => ({
      name: entry.name,
      kind: STATUTORY_NAME_SET.has(entry.name) ? ("statutory" as const) : entry.kind,
    }));
    const sorted = upgraded
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => FESTIVAL_KIND_PRIORITY[a.entry.kind] - FESTIVAL_KIND_PRIORITY[b.entry.kind] || a.index - b.index)
      .map((item) => item.entry);
    const seen = new Set<string>();
    const deduped: CalendarFestival[] = [];
    for (const entry of sorted) {
      if (seen.has(entry.name)) continue;
      seen.add(entry.name);
      deduped.push(entry);
    }
    byDate.set(date, deduped);
  }
  return { byDate };
}

// ============================================================================
// 服务实现
// ============================================================================

interface ResolvedHolidayOptions {
  fetchImpl: typeof fetch | null;
  now: () => number;
  store: HolidayStore | null;
  assetsDir: string;
  log: (message: string) => void;
  autoRefresh: boolean;
  updateIntervalMs: number;
  fetchTimeoutMs: number;
  useMirror: boolean;
}

function resolveOptions(options: HolidayCalendarOptions): ResolvedHolidayOptions {
  const log = options.log ?? (() => {});
  const fetchImpl =
    options.fetch === undefined
      ? typeof globalThis.fetch === "function"
        ? globalThis.fetch.bind(globalThis)
        : null
      : options.fetch;
  const testRuntime = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
  const autoRefresh = options.autoRefresh ?? (fetchImpl !== null && (options.fetch !== undefined || !testRuntime));
  const dataDir = (options.dataDir ?? "").trim();
  const store =
    options.store !== undefined
      ? options.store
      : dataDir
        ? createFileHolidayStore(holidayCachePath(dataDir))
        : null;
  const updateIntervalMs =
    typeof options.updateIntervalMs === "number" && Number.isFinite(options.updateIntervalMs)
      ? Math.max(0, Math.floor(options.updateIntervalMs))
      : HOLIDAY_UPDATE_INTERVAL_MS;
  const fetchTimeoutMs =
    typeof options.fetchTimeoutMs === "number" && Number.isFinite(options.fetchTimeoutMs) && options.fetchTimeoutMs > 0
      ? Math.floor(options.fetchTimeoutMs)
      : HOLIDAY_FETCH_TIMEOUT_MS;
  return {
    fetchImpl,
    now: options.now ?? Date.now,
    store,
    assetsDir: options.assetsDir ?? resolveCalendarAssetsDir(),
    log,
    autoRefresh,
    updateIntervalMs,
    fetchTimeoutMs,
    useMirror: options.useMirror ?? true,
  };
}

type FetchYearResult = { ok: true; doc: HolidayCnYear; source: string } | { ok: false; error: string };

export class HolidayCalendarService implements HolidayCalendar {
  private readonly opts: ResolvedHolidayOptions;
  private readonly builtin = new Map<number, HolidayCnYear>();
  private readonly cacheYears = new Map<number, HolidayCnYear>();
  private cacheUpdatedAt = 0;
  private cacheSources: string[] = [];
  private lastError: string | undefined;
  private localLoaded = false;
  private loadStarted = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private refreshing: Promise<HolidayInfo> | null = null;
  private readonly staticFestivals = new Map<number, YearFestivals>();

  constructor(options: HolidayCalendarOptions = {}) {
    this.opts = resolveOptions(options);
  }

  // ---------- 加载 / 刷新 ----------

  /** 同步载入内置数据与持久化缓存；autoRefresh 开启时再刷新一次并启动每日定时。 */
  async load(): Promise<HolidayInfo> {
    this.ensureLocalLoaded();
    if (this.loadStarted) return this.info();
    this.loadStarted = true;
    if (this.opts.autoRefresh) {
      this.startTimer();
      await this.refresh();
    }
    return this.info();
  }

  /** 强制检查当前/下一年数据；并发调用共享同一次刷新；任何失败都体现在 lastError 中而不抛出。 */
  refresh(): Promise<HolidayInfo> {
    if (!this.refreshing) {
      const run = this.doRefresh().finally(() => {
        if (this.refreshing === run) this.refreshing = null;
      });
      this.refreshing = run;
    }
    return this.refreshing;
  }

  info(): HolidayInfo {
    // 未显式 load() 时也先同步载入内置/缓存，host 在任何时机查状态都能看到内置年份。
    this.ensureLocalLoaded();
    const yearSet = new Set<number>();
    for (const year of this.builtin.keys()) yearSet.add(year);
    for (const year of this.cacheYears.keys()) yearSet.add(year);
    const years = [...yearSet].sort((a, b) => a - b);
    const sources: string[] = [];
    if (this.builtin.size > 0) sources.push(HOLIDAY_SOURCE_BUILTIN);
    if (this.cacheYears.size > 0) sources.push(HOLIDAY_SOURCE_CACHE);
    for (const host of this.cacheSources) {
      if (host && !sources.includes(host)) sources.push(host);
    }
    const info: HolidayInfo = { updatedAt: this.cacheUpdatedAt, years, sources };
    if (this.lastError) info.lastError = this.lastError;
    return info;
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // HostService supports stop → start on the same instance. Allow a later
    // load() to recreate the auto-refresh timer after shutdown.
    this.loadStarted = false;
  }

  // ---------- 查询 ----------

  days(from: string, to: string): CalendarDayInfo[] {
    this.ensureLocalLoaded();
    const start = requireCalendarDate(from, "from");
    const end = requireCalendarDate(to, "to");
    if (start > end) throw new CalendarError("开始日期不能晚于结束日期");
    const span = calendarDaySpan(start, end);
    if (span + 1 > HOLIDAY_MAX_RANGE_DAYS) {
      throw new CalendarError("日期区间过大（最多 " + HOLIDAY_MAX_RANGE_DAYS + " 天）");
    }
    const result: CalendarDayInfo[] = [];
    for (let offset = 0; offset <= span; offset += 1) {
      result.push(this.buildDay(addCalendarDays(start, offset)));
    }
    return result;
  }

  day(date: string): CalendarDayInfo {
    this.ensureLocalLoaded();
    return this.buildDay(requireCalendarDate(date));
  }

  festivalNames(date: string): string[] {
    return this.day(date).festivals.map((festival) => festival.name);
  }

  // ---------- 内部：数据装载 ----------

  private ensureLocalLoaded(): void {
    if (this.localLoaded) return;
    this.localLoaded = true;
    const builtin = loadBuiltinYears(this.opts.assetsDir, this.opts.log);
    for (const [year, doc] of builtin) this.builtin.set(year, doc);
    if (builtin.size === 0) {
      this.opts.log("未找到可用的内置节假日数据：" + this.opts.assetsDir);
    }
    if (!this.opts.store) return;
    try {
      const loaded = normalizeCache(this.opts.store.load(), this.opts.log);
      if (!loaded) return;
      for (const [year, doc] of loaded.years) this.cacheYears.set(year, doc);
      this.cacheUpdatedAt = loaded.updatedAt;
      this.cacheSources = loaded.sources;
      if (loaded.lastError) this.lastError = loaded.lastError;
    } catch (error) {
      this.opts.log("读取节假日缓存失败：" + errorText(error));
    }
  }

  private buildDay(date: string): CalendarDayInfo {
    const year = Number(date.slice(0, 4));
    const doc = this.holidayDocFor(year);
    let holiday: HolidayDayType | undefined;
    let holidayName: string | undefined;
    if (doc) {
      const found = doc.days.find((item) => item.date === date);
      if (found) {
        holiday = found.isOffDay ? "rest" : "work";
        holidayName = found.name;
      }
    }
    const festivals = this.yearFestivals(year).byDate.get(date) ?? [];
    const info: CalendarDayInfo = { date, festivals: festivals.map((festival) => ({ ...festival })) };
    if (holiday) {
      info.holiday = holiday;
      if (holidayName) info.holidayName = holidayName;
    }
    return info;
  }

  private holidayDocFor(year: number): HolidayCnYear | undefined {
    return this.cacheYears.get(year) ?? this.builtin.get(year);
  }

  private yearFestivals(year: number): YearFestivals {
    const cached = this.staticFestivals.get(year);
    if (cached) return cached;
    const computed = computeYearFestivals(year, this.opts.log);
    this.staticFestivals.set(year, computed);
    return computed;
  }

  // ---------- 内部：自动更新 ----------

  private safeNow(): number {
    const value = this.opts.now();
    return Number.isFinite(value) ? Math.floor(value) : Date.now();
  }

  private targetYears(nowMs: number): number[] {
    const current = new Date(nowMs).getFullYear();
    return [current, current + 1];
  }

  private startTimer(): void {
    if (this.timer || !this.opts.autoRefresh || this.opts.updateIntervalMs <= 0) return;
    this.timer = setInterval(() => {
      void this.refresh();
    }, this.opts.updateIntervalMs);
    this.timer.unref?.();
  }

  private async doRefresh(): Promise<HolidayInfo> {
    this.ensureLocalLoaded();
    const nowMs = this.safeNow();
    const targetYears = this.targetYears(nowMs);
    const errors: string[] = [];
    const fetched: Array<{ year: number; doc: HolidayCnYear; source: string }> = [];
    for (const year of targetYears) {
      try {
        const result = await this.fetchYear(year);
        if (result.ok) fetched.push({ year, doc: result.doc, source: result.source });
        else errors.push(year + " 年：" + result.error);
      } catch (error) {
        errors.push(year + " 年：" + errorText(error));
      }
    }
    if (fetched.length > 0) {
      for (const item of fetched) this.cacheYears.set(item.year, item.doc);
      this.cacheUpdatedAt = nowMs;
      const newHosts = [...new Set(fetched.map((item) => item.source))];
      this.cacheSources = errors.length === 0 ? newHosts : [...new Set([...this.cacheSources, ...newHosts])];
      this.lastError = errors.length > 0 ? errors.join("；") : undefined;
      this.persistCache();
      this.opts.log(
        "节假日数据已更新（" +
          fetched.map((item) => item.year + "←" + item.source).join("、") +
          (errors.length > 0 ? "；部分失败：" + errors.join("；") : "") +
          "）",
      );
    } else {
      this.lastError = errors.length > 0 ? errors.join("；") : "没有可更新的年份";
      if (this.cacheYears.size > 0) this.persistCache();
      this.opts.log(
        "节假日数据更新失败，继续使用" + (this.cacheYears.size > 0 ? "缓存" : "内置") + "数据：" + this.lastError,
      );
    }
    return this.info();
  }

  private persistCache(): void {
    if (!this.opts.store) return;
    const years: Record<string, HolidayCnYear> = {};
    for (const year of [...this.cacheYears.keys()].sort((a, b) => a - b)) {
      years[String(year)] = this.cacheYears.get(year)!;
    }
    const snapshot: HolidayCacheSnapshot = {
      version: HOLIDAY_CACHE_VERSION,
      updatedAt: this.cacheUpdatedAt,
      sources: [...this.cacheSources],
      years,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
    try {
      this.opts.store.save(snapshot);
    } catch (error) {
      this.opts.log("写入节假日缓存失败（不影响本次使用）：" + errorText(error));
    }
  }

  private async fetchYear(year: number): Promise<FetchYearResult> {
    const fetchImpl = this.opts.fetchImpl;
    if (!fetchImpl) return { ok: false, error: "未配置网络请求" };
    const candidates: Array<{ url: string; host: string }> = [
      { url: HOLIDAY_RAW_BASE + "/" + year + ".json", host: HOLIDAY_REMOTE_HOST_RAW },
    ];
    if (this.opts.useMirror) {
      candidates.push({ url: HOLIDAY_MIRROR_BASE + "/" + year + ".json", host: HOLIDAY_REMOTE_HOST_MIRROR });
    }
    const errors: string[] = [];
    for (const candidate of candidates) {
      try {
        const text = await this.fetchText(fetchImpl, candidate.url);
        const parsed = parseHolidayCnYear(text, year);
        if (!parsed.ok) {
          errors.push(candidate.host + "：" + parsed.error);
          continue;
        }
        return { ok: true, doc: parsed.value, source: candidate.host };
      } catch (error) {
        errors.push(candidate.host + "：" + errorText(error));
      }
    }
    return { ok: false, error: errors.join("；") };
  }

  private async fetchText(fetchImpl: typeof fetch, url: string): Promise<string> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.opts.fetchTimeoutMs);
    timeout.unref?.();
    try {
      const response = await fetchImpl(url, {
        method: "GET",
        signal: controller.signal,
        headers: { accept: "application/json", "user-agent": "whale-chat-host/1.4 (holiday-cn)" },
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      const text = await response.text();
      if (text.length > MAX_HOLIDAY_JSON_BYTES) throw new Error("响应过大（" + text.length + " 字符）");
      return text;
    } finally {
      clearTimeout(timeout);
    }
  }
}

/** 工厂：按契约第 3.1 节创建节假日数据服务。 */
export function createHolidayCalendar(options: HolidayCalendarOptions = {}): HolidayCalendar {
  return new HolidayCalendarService(options);
}
