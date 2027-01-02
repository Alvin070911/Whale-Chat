import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CalendarError } from "../src/calendar.js";
import {
  FESTIVAL_KIND_PRIORITY,
  HOLIDAY_BUILTIN_YEARS,
  HOLIDAY_CACHE_FILENAME,
  HOLIDAY_MIRROR_BASE,
  HOLIDAY_RAW_BASE,
  HOLIDAY_REMOTE_HOST_MIRROR,
  HOLIDAY_REMOTE_HOST_RAW,
  HOLIDAY_SOURCE_BUILTIN,
  HOLIDAY_SOURCE_CACHE,
  STATUTORY_FESTIVAL_NAMES,
  createHolidayCalendar,
  gregorianFestivalsForYear,
  holidayCachePath,
  normalizeHolidayDate,
  parseHolidayCnYear,
  resolveCalendarAssetsDir,
  type CalendarDayInfo,
  type HolidayCacheSnapshot,
  type HolidayCalendar,
  type HolidayCalendarOptions,
  type HolidayCnYear,
  type HolidayStore,
} from "../src/calendar-days.js";

const tempDirs: string[] = [];
const calendars: HolidayCalendar[] = [];
const ASSETS_DIR = resolveCalendarAssetsDir();
/** 2026-07-01 12:00 UTC：任意时区下都是 2026 年，刷新目标固定为 2026 / 2027。 */
const FAKE_NOW = Date.UTC(2026, 6, 1, 12, 0, 0);

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "whale-cal-days-"));
  tempDirs.push(dir);
  return dir;
}

function open(options: HolidayCalendarOptions = {}): HolidayCalendar {
  const calendar = createHolidayCalendar({ autoRefresh: false, fetch: null, ...options });
  calendars.push(calendar);
  return calendar;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const calendar of calendars.splice(0)) calendar.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function builtinDoc(year: number): HolidayCnYear {
  return JSON.parse(readFileSync(path.join(ASSETS_DIR, `holidays-${year}.json`), "utf8")) as HolidayCnYear;
}

function cloneBuiltin(year: number): HolidayCnYear {
  return JSON.parse(JSON.stringify(builtinDoc(year))) as HolidayCnYear;
}

/** 模拟线上更新：2026 修改元旦为调休上班并新增 3/2；2027 新增 6/15，其余沿用官方数据。 */
function updated2026(): HolidayCnYear {
  const doc = cloneBuiltin(2026);
  doc.days = doc.days.filter((day) => day.date !== "2026-01-01" && day.date !== "2026-03-02");
  doc.days.push({ name: "更新元旦", date: "2026-01-01", isOffDay: false });
  doc.days.push({ name: "更新假期", date: "2026-03-02", isOffDay: true });
  return doc;
}

function updated2027(): HolidayCnYear {
  const doc = cloneBuiltin(2027);
  doc.days = doc.days.filter((day) => day.date !== "2027-06-15");
  doc.days.push({ name: "更新假期", date: "2027-06-15", isOffDay: true });
  return doc;
}

const rawUrl = (year: number): string => `${HOLIDAY_RAW_BASE}/${year}.json`;
const mirrorUrl = (year: number): string => `${HOLIDAY_MIRROR_BASE}/${year}.json`;

type FetchRoute = unknown | (() => unknown | Promise<unknown>);

/** 极简假 fetch：按 URL 返回 JSON / Response / Error / 函数；未配置的 URL 返回 404。 */
function makeFetch(routes: Record<string, FetchRoute>) {
  const calls: string[] = [];
  const impl = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    const route = routes[url];
    const value = typeof route === "function" ? await (route as () => unknown | Promise<unknown>)() : route;
    if (value === undefined) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    if (value instanceof Response) return value;
    if (value instanceof Error) throw value;
    return new Response(typeof value === "string" ? value : JSON.stringify(value), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fetch: impl, calls };
}

const SOLAR_TERMS_2027: ReadonlyArray<readonly [string, string]> = [
  ["2027-01-05", "小寒"],
  ["2027-01-20", "大寒"],
  ["2027-02-04", "立春"],
  ["2027-02-19", "雨水"],
  ["2027-03-06", "惊蛰"],
  ["2027-03-21", "春分"],
  ["2027-04-05", "清明"],
  ["2027-04-20", "谷雨"],
  ["2027-05-06", "立夏"],
  ["2027-05-21", "小满"],
  ["2027-06-06", "芒种"],
  ["2027-06-21", "夏至"],
  ["2027-07-07", "小暑"],
  ["2027-07-23", "大暑"],
  ["2027-08-08", "立秋"],
  ["2027-08-23", "处暑"],
  ["2027-09-08", "白露"],
  ["2027-09-23", "秋分"],
  ["2027-10-08", "寒露"],
  ["2027-10-23", "霜降"],
  ["2027-11-07", "立冬"],
  ["2027-11-22", "小雪"],
  ["2027-12-07", "大雪"],
  ["2027-12-22", "冬至"],
];
const SOLAR_TERM_NAMES = SOLAR_TERMS_2027.map(([, name]) => name);

function festivalNamesOf(days: CalendarDayInfo[]): string[] {
  return days.flatMap((day) => day.festivals.map((festival) => festival.name));
}

describe("内置数据与基本信息", () => {
  it("内置 2024–2027 数据、README 与 MIT 许可齐全", () => {
    expect(HOLIDAY_BUILTIN_YEARS).toEqual([2024, 2025, 2026, 2027]);
    expect(ASSETS_DIR).toBeTruthy();
    for (const year of HOLIDAY_BUILTIN_YEARS) {
      const file = path.join(ASSETS_DIR, `holidays-${year}.json`);
      expect(existsSync(file), file).toBe(true);
      const parsed = parseHolidayCnYear(readFileSync(file, "utf8"), year);
      expect(parsed.ok, `${year} 内置数据应通过校验`).toBe(true);
      if (parsed.ok) {
        expect(parsed.value.year).toBe(year);
        expect(parsed.value.days.length).toBeGreaterThan(0);
        expect(parsed.value.papers.length).toBeGreaterThan(0);
      }
    }
    const readme = readFileSync(path.join(ASSETS_DIR, "README.md"), "utf8");
    expect(readme).toContain("NateScarlet/holiday-cn");
    expect(readme).toContain("MIT");
    expect(readme).toContain("chinese-days");
    const license = readFileSync(path.join(ASSETS_DIR, "LICENSE-holiday-cn"), "utf8");
    expect(license).toContain("MIT License");
    expect(license).toContain("Copyright (c) 2019 NateScarlet");
  });

  it("load() 离线载入内置数据，info 形状符合契约", async () => {
    const calendar = open();
    // 未 load 前 info() 也会同步载入内置数据（host 启动早期查状态也能看到）
    expect(calendar.info().years).toEqual([2024, 2025, 2026, 2027]);
    expect(calendar.info().sources).toEqual([HOLIDAY_SOURCE_BUILTIN]);
    const info = await calendar.load();
    expect(info).toEqual({
      updatedAt: 0,
      years: [2024, 2025, 2026, 2027],
      sources: [HOLIDAY_SOURCE_BUILTIN],
    });
    expect("lastError" in info).toBe(false);
    expect(calendar.info()).toEqual(info);
    // 重复 load 安全
    expect(await calendar.load()).toEqual(info);
  });

  it("day() / days() / festivalNames() 的区间、空日与拷贝语义", async () => {
    const calendar = open();
    await calendar.load();
    const range = calendar.days("2027-02-03", "2027-02-07");
    expect(range.map((day) => day.date)).toEqual(["2027-02-03", "2027-02-04", "2027-02-05", "2027-02-06", "2027-02-07"]);
    expect(range[0]).toEqual({ date: "2027-02-03", festivals: [] });
    expect(range[1]).toEqual({ date: "2027-02-04", festivals: [{ name: "立春", kind: "solarTerm" }] });
    expect(range[2]).toEqual({
      date: "2027-02-05",
      holiday: "rest",
      holidayName: "春节",
      festivals: [{ name: "除夕", kind: "traditional" }],
    });
    expect(range[3]).toEqual({
      date: "2027-02-06",
      holiday: "rest",
      holidayName: "春节",
      festivals: [{ name: "春节", kind: "statutory" }],
    });
    expect(range[4]).toEqual({ date: "2027-02-07", holiday: "rest", holidayName: "春节", festivals: [] });
    expect(calendar.day("2027-03-01")).toEqual({ date: "2027-03-01", festivals: [] });
    expect(calendar.festivalNames("2027-02-05")).toEqual(["除夕"]);
    expect(calendar.festivalNames("2027-10-08")).toEqual(["重阳", "寒露"]);
    expect(calendar.festivalNames("2027-03-01")).toEqual([]);
    // 返回的是拷贝，外部修改不会污染缓存
    const first = calendar.day("2027-02-06");
    first.festivals[0]!.name = "篡改";
    first.festivals.push({ name: "多出来", kind: "gregorian" });
    expect(calendar.day("2027-02-06").festivals).toEqual([{ name: "春节", kind: "statutory" }]);
    // 非法参数抛 CalendarError(400)，host 现有 calendarError 可直接映射
    for (const bad of ["2027-02-30", "2027-1-1", "bad", ""]) {
      expect(() => calendar.day(bad), bad).toThrowError(CalendarError);
    }
    let thrown: unknown = null;
    try {
      calendar.days("2027-03-02", "2027-03-01");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CalendarError);
    expect((thrown as CalendarError).status).toBe(400);
    expect(() => calendar.days("not-a-date", "2027-03-01")).toThrowError(CalendarError);
    expect(() => calendar.days("2027-01-01", "2040-01-01")).toThrowError(/日期区间过大/);
    // 10 年区间（3653 天）允许
    expect(calendar.days("2027-01-01", "2036-12-31")).toHaveLength(3653);
    expect(normalizeHolidayDate("2028-02-29")).toBe("2028-02-29");
    expect(normalizeHolidayDate("2027-02-29")).toBeNull();
    expect(normalizeHolidayDate(" 2027-02-05 ")).toBe("2027-02-05");
  });
});

describe("2027 节日 / 节气 / 休班", () => {
  it("春节、除夕、元宵与调休班：法定节日只在节日当天", async () => {
    const calendar = open();
    await calendar.load();
    expect(calendar.day("2027-02-05")).toEqual({
      date: "2027-02-05",
      holiday: "rest",
      holidayName: "春节",
      festivals: [{ name: "除夕", kind: "traditional" }],
    });
    expect(calendar.day("2027-02-06")).toEqual({
      date: "2027-02-06",
      holiday: "rest",
      holidayName: "春节",
      festivals: [{ name: "春节", kind: "statutory" }],
    });
    // 假期中间没有节日的休息日：带 holiday/holidayName，但 festivals 为空
    expect(calendar.day("2027-02-08")).toEqual({
      date: "2027-02-08",
      holiday: "rest",
      holidayName: "春节",
      festivals: [],
    });
    // 调休上班日：holiday=work + holidayName，但春节不算当天节日
    expect(calendar.day("2027-01-31")).toEqual({
      date: "2027-01-31",
      holiday: "work",
      holidayName: "春节",
      festivals: [],
    });
    expect(calendar.day("2027-02-14")).toEqual({
      date: "2027-02-14",
      holiday: "work",
      holidayName: "春节",
      festivals: [{ name: "情人节", kind: "gregorian" }],
    });
    expect(calendar.day("2027-02-20")).toEqual({
      date: "2027-02-20",
      festivals: [{ name: "元宵", kind: "traditional" }],
    });
    // 劳动节 / 清明节 / 国庆节：只有节日当天是 statutory，其余假期天只有休/班角标
    expect(calendar.day("2027-04-05")).toEqual({
      date: "2027-04-05",
      holiday: "rest",
      holidayName: "清明节",
      festivals: [{ name: "清明", kind: "statutory" }],
    });
    expect(calendar.day("2027-04-03")).toEqual({
      date: "2027-04-03",
      holiday: "rest",
      holidayName: "清明节",
      festivals: [],
    });
    expect(calendar.day("2027-05-01")).toEqual({
      date: "2027-05-01",
      holiday: "rest",
      holidayName: "劳动节",
      festivals: [{ name: "劳动节", kind: "statutory" }],
    });
    expect(calendar.day("2027-05-04")).toEqual({
      date: "2027-05-04",
      holiday: "rest",
      holidayName: "劳动节",
      festivals: [{ name: "青年节", kind: "gregorian" }],
    });
    expect(calendar.day("2027-10-01")).toEqual({
      date: "2027-10-01",
      holiday: "rest",
      holidayName: "国庆节",
      festivals: [{ name: "国庆节", kind: "statutory" }],
    });
    expect(calendar.day("2027-10-02")).toEqual({
      date: "2027-10-02",
      holiday: "rest",
      holidayName: "国庆节",
      festivals: [],
    });
    // 普通周末 / 工作日不带 holiday
    expect(calendar.day("2027-03-06").holiday).toBeUndefined();
    expect(calendar.day("2027-03-06").holidayName).toBeUndefined();
    expect("holiday" in calendar.day("2027-03-06")).toBe(false);
    expect(calendar.day("2027-02-20").holiday).toBeUndefined();
  });

  it("2024–2026 内置数据：除夕与春节", async () => {
    const calendar = open();
    await calendar.load();
    expect(calendar.day("2024-02-09")).toEqual({
      date: "2024-02-09",
      festivals: [{ name: "除夕", kind: "traditional" }],
    });
    expect(calendar.day("2024-02-10")).toMatchObject({ holiday: "rest", holidayName: "春节" });
    expect(calendar.day("2024-02-10").festivals).toEqual([{ name: "春节", kind: "statutory" }]);
    expect(calendar.day("2025-01-28")).toMatchObject({ holiday: "rest", holidayName: "春节" });
    expect(calendar.day("2025-01-28").festivals).toEqual([{ name: "除夕", kind: "traditional" }]);
    expect(calendar.day("2025-01-29")).toMatchObject({ holiday: "rest", holidayName: "春节" });
    expect(calendar.day("2025-01-29").festivals).toEqual([{ name: "春节", kind: "statutory" }]);
    expect(calendar.day("2026-02-17")).toMatchObject({ holiday: "rest", holidayName: "春节" });
    expect(calendar.day("2026-02-17").festivals).toEqual([{ name: "春节", kind: "statutory" }]);
  });

  it("传统节日按实际日期展示（含与节气同日）", async () => {
    const calendar = open();
    await calendar.load();
    const expected: Record<string, Array<{ name: string; kind: string }>> = {
      "2027-01-15": [{ name: "腊八", kind: "traditional" }],
      "2027-01-30": [{ name: "小年", kind: "traditional" }],
      "2027-02-05": [{ name: "除夕", kind: "traditional" }],
      "2027-02-06": [{ name: "春节", kind: "statutory" }],
      "2027-02-20": [{ name: "元宵", kind: "traditional" }],
      "2027-03-09": [{ name: "龙抬头", kind: "traditional" }],
      "2027-06-09": [{ name: "端午", kind: "statutory" }],
      "2027-08-08": [
        { name: "七夕", kind: "traditional" },
        { name: "立秋", kind: "solarTerm" },
      ],
      "2027-08-16": [{ name: "中元", kind: "traditional" }],
      "2027-09-15": [{ name: "中秋", kind: "statutory" }],
      "2027-10-08": [
        { name: "重阳", kind: "traditional" },
        { name: "寒露", kind: "solarTerm" },
      ],
      "2027-12-22": [{ name: "冬至", kind: "traditional" }],
    };
    for (const [date, festivals] of Object.entries(expected)) {
      expect(calendar.day(date).festivals, date).toEqual(festivals);
    }
    // 小年只标腊月二十三；1/31 是腊月二十四且为调休班，不标小年
    expect(calendar.festivalNames("2027-01-31")).toEqual([]);
  });

  it("24 节气全部覆盖；清明/冬至按名字合并并保留更高 kind", async () => {
    const calendar = open();
    await calendar.load();
    const days = calendar.days("2027-01-01", "2027-12-31");
    expect(days).toHaveLength(365);
    const byDate = new Map(days.map((day) => [day.date, day]));
    for (const [date, name] of SOLAR_TERMS_2027) {
      const info = byDate.get(date);
      expect(info, date).toBeDefined();
      expect(info!.festivals.filter((festival) => festival.name === name), `${date} ${name}`).toHaveLength(1);
    }
    expect(festivalNamesOf(days).filter((name) => SOLAR_TERM_NAMES.includes(name)).sort()).toEqual([...SOLAR_TERM_NAMES].sort());
    expect(byDate.get("2027-04-05")!.festivals).toEqual([{ name: "清明", kind: "statutory" }]);
    expect(byDate.get("2027-12-22")!.festivals).toEqual([{ name: "冬至", kind: "traditional" }]);
    // 未来年份（无 holiday-cn 数据）仍能算出 24 节气与法定节日
    const days2030 = calendar.days("2030-01-01", "2030-12-31");
    expect(festivalNamesOf(days2030).filter((name) => SOLAR_TERM_NAMES.includes(name)).sort()).toEqual([...SOLAR_TERM_NAMES].sort());
    expect(calendar.day("2030-02-02").festivals).toEqual([{ name: "除夕", kind: "traditional" }]);
    expect(calendar.day("2030-02-03").festivals).toEqual([{ name: "春节", kind: "statutory" }]);
    expect(calendar.day("2030-02-03").holiday).toBeUndefined();
  });

  it("常见公历节日（情人节/母亲节/父亲节/感恩节等）", async () => {
    const calendar = open();
    await calendar.load();
    const expected: ReadonlyArray<readonly [string, string]> = [
      ["2027-01-01", "元旦"],
      ["2027-02-14", "情人节"],
      ["2027-03-08", "妇女节"],
      ["2027-03-12", "植树节"],
      ["2027-04-01", "愚人节"],
      ["2027-05-01", "劳动节"],
      ["2027-05-04", "青年节"],
      ["2027-05-09", "母亲节"],
      ["2027-06-01", "儿童节"],
      ["2027-06-20", "父亲节"],
      ["2027-07-01", "建党节"],
      ["2027-08-01", "建军节"],
      ["2027-09-10", "教师节"],
      ["2027-10-01", "国庆节"],
      ["2027-10-31", "万圣节"],
      ["2027-11-25", "感恩节"],
      ["2027-12-24", "平安夜"],
      ["2027-12-25", "圣诞节"],
    ];
    for (const [date, name] of expected) {
      expect(calendar.festivalNames(date), date).toContain(name);
    }
    expect(calendar.day("2027-01-01").festivals).toEqual([{ name: "元旦", kind: "statutory" }]);
    expect(calendar.day("2027-05-01").festivals).toEqual([{ name: "劳动节", kind: "statutory" }]);
    expect(calendar.day("2027-10-01").festivals).toEqual([{ name: "国庆节", kind: "statutory" }]);
    expect(calendar.day("2027-02-14").festivals).toEqual([{ name: "情人节", kind: "gregorian" }]);
    // 母亲节 = 5 月第 2 个星期日，父亲节 = 6 月第 3 个星期日，感恩节 = 11 月第 4 个星期四
    expect(calendar.festivalNames("2027-05-02")).not.toContain("母亲节");
    expect(calendar.festivalNames("2027-05-16")).not.toContain("母亲节");
    expect(calendar.festivalNames("2027-06-13")).not.toContain("父亲节");
    expect(calendar.festivalNames("2027-11-18")).not.toContain("感恩节");
    expect(gregorianFestivalsForYear(2027)).toHaveLength(18);
    const names2027 = Object.fromEntries(gregorianFestivalsForYear(2027).map((item) => [item.name, item.date]));
    expect(names2027["母亲节"]).toBe("2027-05-09");
    expect(names2027["父亲节"]).toBe("2027-06-20");
    expect(names2027["感恩节"]).toBe("2027-11-25");
    // 2028 闰年：星期规则仍正确
    const names2028 = Object.fromEntries(gregorianFestivalsForYear(2028).map((item) => [item.name, item.date]));
    expect(names2028["母亲节"]).toBe("2028-05-14");
    expect(names2028["父亲节"]).toBe("2028-06-18");
    expect(names2028["感恩节"]).toBe("2028-11-23");
    expect(calendar.day("2028-05-14").festivals).toEqual([{ name: "母亲节", kind: "gregorian" }]);
    expect(calendar.days("2028-02-28", "2028-03-01").map((day) => day.date)).toEqual(["2028-02-28", "2028-02-29", "2028-03-01"]);
  });

  it("festivals 始终按优先级排序、同名去重；法定节日名单固定", async () => {
    expect(STATUTORY_FESTIVAL_NAMES).toEqual(["元旦", "春节", "清明", "劳动节", "端午", "中秋", "国庆节"]);
    const calendar = open();
    await calendar.load();
    const all = calendar.days("2027-01-01", "2030-12-31");
    let withFestivals = 0;
    let previousDate = "";
    for (const day of all) {
      expect(day.date > previousDate, day.date).toBe(true);
      previousDate = day.date;
      const names = day.festivals.map((festival) => festival.name);
      expect(new Set(names).size, day.date).toBe(names.length);
      for (let index = 1; index < day.festivals.length; index += 1) {
        const before = FESTIVAL_KIND_PRIORITY[day.festivals[index - 1]!.kind];
        const after = FESTIVAL_KIND_PRIORITY[day.festivals[index]!.kind];
        expect(after, day.date).toBeGreaterThanOrEqual(before);
      }
      if (day.festivals.length > 0) withFestivals += 1;
    }
    expect(all).toHaveLength(365 + 366 + 365 + 365);
    expect(withFestivals).toBeGreaterThan(200);
  });
});

describe("holiday-cn 数据校验", () => {
  it("接受合法 schema（含 BOM、额外字段、乱序 days）并归一", () => {
    const raw = {
      $schema: "https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/schema.json",
      $id: "https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/2027.json",
      year: 2027,
      papers: ["https://www.gov.cn/example"],
      days: [
        { name: "调休", date: "2027-01-02", isOffDay: false, note: "extra" },
        { name: " 元旦 ", date: "2027-01-01", isOffDay: true },
      ],
    };
    const parsed = parseHolidayCnYear(raw, 2027);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value).toEqual({
        year: 2027,
        papers: ["https://www.gov.cn/example"],
        days: [
          { name: "元旦", date: "2027-01-01", isOffDay: true },
          { name: "调休", date: "2027-01-02", isOffDay: false },
        ],
      });
    }
    expect(parseHolidayCnYear(JSON.stringify(raw), 2027).ok).toBe(true);
    expect(parseHolidayCnYear("\uFEFF" + JSON.stringify(raw), 2027).ok).toBe(true);
    expect(parseHolidayCnYear(raw).ok).toBe(true);
  });

  it("严格拒绝非法 schema", () => {
    const day = { name: "元旦", date: "2027-01-01", isOffDay: true };
    const cases: Array<[string, unknown, number?]> = [
      ["非对象", [], 2027],
      ["非法 JSON", "{bad", 2027],
      ["year 缺失", { papers: [], days: [day] }, 2027],
      ["year 非整数", { year: 2027.5, papers: [], days: [day] }, 2027],
      ["year 越界", { year: 1999, papers: [], days: [{ ...day, date: "1999-01-01" }] }],
      ["year 与期望不符", { year: 2026, papers: [], days: [{ ...day, date: "2026-01-01" }] }, 2027],
      ["papers 非数组", { year: 2027, papers: "x", days: [day] }, 2027],
      ["papers 含非字符串", { year: 2027, papers: [1], days: [day] }, 2027],
      ["days 非数组", { year: 2027, papers: [], days: {} }, 2027],
      ["days 为空", { year: 2027, papers: [], days: [] }, 2027],
      ["day 非对象", { year: 2027, papers: [], days: ["x"] }, 2027],
      ["name 为空", { year: 2027, papers: [], days: [{ ...day, name: "  " }] }, 2027],
      ["date 非法", { year: 2027, papers: [], days: [{ ...day, date: "2027-02-30" }] }, 2027],
      ["date 跨年", { year: 2027, papers: [], days: [{ ...day, date: "2028-01-01" }] }, 2027],
      ["isOffDay 非布尔", { year: 2027, papers: [], days: [{ ...day, isOffDay: 1 }] }, 2027],
      [
        "日期重复",
        { year: 2027, papers: [], days: [day, { ...day, name: "重复" }] },
        2027,
      ],
    ];
    for (const [label, value, expected] of cases) {
      const parsed = parseHolidayCnYear(value, expected);
      expect(parsed.ok, label).toBe(false);
      if (!parsed.ok) expect(parsed.error, label).toBeTruthy();
    }
  });
});

describe("自动更新：成功 / 镜像回退 / 失败保留旧数据", () => {
  it("load 注入 fetch 时自动刷新当前/下一年，校验后覆盖内置并落盘", async () => {
    const dir = tempDir();
    const { fetch, calls } = makeFetch({ [rawUrl(2026)]: updated2026(), [rawUrl(2027)]: updated2027() });
    const calendar = createHolidayCalendar({ fetch, now: () => FAKE_NOW, dataDir: dir, autoRefresh: true });
    calendars.push(calendar);
    const info = await calendar.load();
    expect(calls).toEqual([rawUrl(2026), rawUrl(2027)]);
    expect(info).toEqual({
      updatedAt: FAKE_NOW,
      years: [2024, 2025, 2026, 2027],
      sources: [HOLIDAY_SOURCE_BUILTIN, HOLIDAY_SOURCE_CACHE, HOLIDAY_REMOTE_HOST_RAW],
    });
    expect("lastError" in info).toBe(false);
    // 更新覆盖内置数据
    expect(calendar.day("2026-01-01")).toEqual({
      date: "2026-01-01",
      holiday: "work",
      holidayName: "更新元旦",
      festivals: [{ name: "元旦", kind: "statutory" }],
    });
    expect(calendar.day("2026-03-02")).toEqual({
      date: "2026-03-02",
      holiday: "rest",
      holidayName: "更新假期",
      festivals: [],
    });
    expect(calendar.day("2027-06-15")).toEqual({
      date: "2027-06-15",
      holiday: "rest",
      holidayName: "更新假期",
      festivals: [],
    });
    // 未改动的官方日期仍正常
    expect(calendar.day("2027-02-06")).toMatchObject({ holiday: "rest", holidayName: "春节" });
    // 落盘缓存文件
    const cacheFile = path.join(dir, HOLIDAY_CACHE_FILENAME);
    expect(cacheFile).toBe(holidayCachePath(dir));
    expect(existsSync(cacheFile)).toBe(true);
    const snapshot = JSON.parse(readFileSync(cacheFile, "utf8")) as HolidayCacheSnapshot;
    expect(snapshot.version).toBe(1);
    expect(snapshot.updatedAt).toBe(FAKE_NOW);
    expect(snapshot.sources).toEqual([HOLIDAY_REMOTE_HOST_RAW]);
    expect(Object.keys(snapshot.years).sort()).toEqual(["2026", "2027"]);
    expect(snapshot.lastError).toBeUndefined();
    expect(snapshot.years["2027"]!.days.some((day) => day.date === "2027-06-15" && day.name === "更新假期")).toBe(true);
    // 新实例从缓存恢复（不联网也能读到更新后的数据）
    const { fetch: failFetch, calls: failCalls } = makeFetch({});
    const restored = createHolidayCalendar({ fetch: failFetch, now: () => FAKE_NOW + 1000, dataDir: dir, autoRefresh: false });
    calendars.push(restored);
    const restoredInfo = await restored.load();
    expect(failCalls).toEqual([]);
    expect(restoredInfo).toEqual({
      updatedAt: FAKE_NOW,
      years: [2024, 2025, 2026, 2027],
      sources: [HOLIDAY_SOURCE_BUILTIN, HOLIDAY_SOURCE_CACHE, HOLIDAY_REMOTE_HOST_RAW],
    });
    expect(restored.day("2027-06-15")).toMatchObject({ holiday: "rest", holidayName: "更新假期" });
    expect(restored.day("2026-01-01")).toMatchObject({ holiday: "work", holidayName: "更新元旦" });
  });

  it("主源失败回退 jsDelivr 镜像，并在 sources 标明镜像来源", async () => {
    const { fetch, calls } = makeFetch({
      [rawUrl(2026)]: new Response("upstream down", { status: 502 }),
      [mirrorUrl(2026)]: updated2026(),
      [rawUrl(2027)]: () => {
        throw new Error("network down");
      },
      [mirrorUrl(2027)]: updated2027(),
    });
    const calendar = createHolidayCalendar({ fetch, now: () => FAKE_NOW, autoRefresh: false });
    calendars.push(calendar);
    const info = await calendar.refresh();
    expect(calls).toEqual([rawUrl(2026), mirrorUrl(2026), rawUrl(2027), mirrorUrl(2027)]);
    expect(info).toEqual({
      updatedAt: FAKE_NOW,
      years: [2024, 2025, 2026, 2027],
      sources: [HOLIDAY_SOURCE_BUILTIN, HOLIDAY_SOURCE_CACHE, HOLIDAY_REMOTE_HOST_MIRROR],
    });
    expect(calendar.day("2027-06-15")).toMatchObject({ holiday: "rest", holidayName: "更新假期" });
    expect(calendar.day("2026-03-02")).toMatchObject({ holiday: "rest", holidayName: "更新假期" });
  });

  it("校验失败保留旧缓存与内置数据，只更新 lastError", async () => {
    const dir = tempDir();
    const seedFetch = makeFetch({ [rawUrl(2026)]: updated2026(), [rawUrl(2027)]: updated2027() });
    const seed = createHolidayCalendar({ fetch: seedFetch.fetch, now: () => FAKE_NOW, dataDir: dir, autoRefresh: false });
    calendars.push(seed);
    const first = await seed.refresh();
    expect(first.lastError).toBeUndefined();
    const later = FAKE_NOW + 24 * 60 * 60 * 1000;
    const bad2026 = { year: 2026, papers: [], days: [{ name: "坏数据", date: "2026-02-30", isOffDay: true }] };
    const bad2027 = { year: 2027, papers: ["x"], days: [{ name: "坏数据", date: "2027-01-01", isOffDay: "yes" }] };
    const badFetch = makeFetch({
      [rawUrl(2026)]: bad2026,
      [mirrorUrl(2026)]: bad2026,
      [rawUrl(2027)]: bad2027,
      [mirrorUrl(2027)]: bad2027,
    });
    const calendar = createHolidayCalendar({ fetch: badFetch.fetch, now: () => later, dataDir: dir, autoRefresh: false });
    calendars.push(calendar);
    const loaded = await calendar.load();
    expect(loaded.updatedAt).toBe(FAKE_NOW);
    expect(loaded.lastError).toBeUndefined();
    const after = await calendar.refresh();
    expect(after.updatedAt).toBe(FAKE_NOW);
    expect(after.lastError).toBeTruthy();
    expect(after.lastError).toContain("2026");
    expect(after.lastError).toContain("2027");
    expect(after.years).toEqual([2024, 2025, 2026, 2027]);
    expect(after.sources).toEqual([HOLIDAY_SOURCE_BUILTIN, HOLIDAY_SOURCE_CACHE, HOLIDAY_REMOTE_HOST_RAW]);
    // 旧缓存数据仍然生效
    expect(calendar.day("2027-06-15")).toMatchObject({ holiday: "rest", holidayName: "更新假期" });
    expect(calendar.day("2026-01-01")).toMatchObject({ holiday: "work", holidayName: "更新元旦" });
    const snapshot = JSON.parse(readFileSync(holidayCachePath(dir), "utf8")) as HolidayCacheSnapshot;
    expect(snapshot.updatedAt).toBe(FAKE_NOW);
    expect(snapshot.years["2027"]!.days.some((day) => day.date === "2027-06-15")).toBe(true);
    expect(snapshot.lastError).toContain("2027");
    // 重启后仍保留旧数据与 lastError
    const restarted = createHolidayCalendar({ fetch: badFetch.fetch, now: () => later, dataDir: dir, autoRefresh: false });
    calendars.push(restarted);
    const restartedInfo = await restarted.load();
    expect(restartedInfo.updatedAt).toBe(FAKE_NOW);
    expect(restartedInfo.lastError).toContain("2026");
    expect(restartedInfo.sources).toEqual([HOLIDAY_SOURCE_BUILTIN, HOLIDAY_SOURCE_CACHE, HOLIDAY_REMOTE_HOST_RAW]);
    expect(restarted.day("2027-06-15").holidayName).toBe("更新假期");
  });

  it("首次更新失败（无缓存）时保留内置数据且不写缓存文件", async () => {
    const dir = tempDir();
    const { fetch } = makeFetch({});
    const calendar = createHolidayCalendar({ fetch, now: () => FAKE_NOW, dataDir: dir, autoRefresh: false });
    calendars.push(calendar);
    const info = await calendar.refresh();
    expect(info.updatedAt).toBe(0);
    expect(info.years).toEqual([2024, 2025, 2026, 2027]);
    expect(info.sources).toEqual([HOLIDAY_SOURCE_BUILTIN]);
    expect(info.lastError).toContain("2026");
    expect(info.lastError).toContain("HTTP 404");
    expect(calendar.day("2027-02-06")).toMatchObject({
      holiday: "rest",
      holidayName: "春节",
      festivals: [{ name: "春节", kind: "statutory" }],
    });
    expect(existsSync(holidayCachePath(dir))).toBe(false);
  });

  it("失败后再次成功：清除 lastError 并推进 updatedAt", async () => {
    const dir = tempDir();
    let failing = true;
    const routes: Record<string, FetchRoute> = {
      [rawUrl(2027)]: () => {
        if (failing) throw new Error("offline");
        return updated2027();
      },
    };
    const { fetch } = makeFetch(routes);
    // 2026 永远失败，2027 先失败后成功；只验证 lastError 清除与年份更新
    const calendar = createHolidayCalendar({ fetch, now: () => FAKE_NOW, dataDir: dir, autoRefresh: false });
    calendars.push(calendar);
    const failed = await calendar.refresh();
    expect(failed.lastError).toContain("2026");
    expect(failed.lastError).toContain("2027");
    expect(failed.updatedAt).toBe(0);
    failing = false;
    const later = FAKE_NOW + 3600_000;
    const calendar2 = createHolidayCalendar({ fetch, now: () => later, dataDir: dir, autoRefresh: false });
    calendars.push(calendar2);
    const recovered = await calendar2.refresh();
    expect(recovered.updatedAt).toBe(later);
    expect(recovered.lastError).toContain("2026");
    expect(recovered.lastError).not.toContain("2027");
    expect(calendar2.day("2027-06-15")).toMatchObject({ holiday: "rest", holidayName: "更新假期" });
    // 2027 已成功的数据已落盘；2026 失败不影响旧内置
    const snapshot = JSON.parse(readFileSync(holidayCachePath(dir), "utf8")) as HolidayCacheSnapshot;
    expect(snapshot.updatedAt).toBe(later);
    expect(Object.keys(snapshot.years)).toEqual(["2027"]);
    expect(snapshot.lastError).toContain("2026");
    // 再成功一次（2026 也成功）→ lastError 清空
    const allGood = makeFetch({ [rawUrl(2026)]: updated2026(), [rawUrl(2027)]: updated2027() });
    const calendar3 = createHolidayCalendar({ fetch: allGood.fetch, now: () => later + 1000, dataDir: dir, autoRefresh: false });
    calendars.push(calendar3);
    const clean = await calendar3.refresh();
    expect(clean.lastError).toBeUndefined();
    expect("lastError" in clean).toBe(false);
    expect(clean.updatedAt).toBe(later + 1000);
    const cleanSnapshot = JSON.parse(readFileSync(holidayCachePath(dir), "utf8")) as HolidayCacheSnapshot;
    expect(cleanSnapshot.lastError).toBeUndefined();
    expect(Object.keys(cleanSnapshot.years).sort()).toEqual(["2026", "2027"]);
  });

  it("部分年份失败：成功的年份更新、失败的年份保留旧数据，并记录 lastError", async () => {
    const dir = tempDir();
    const { fetch } = makeFetch({
      [rawUrl(2026)]: updated2026(),
      [rawUrl(2027)]: { year: 2027, papers: "not-array", days: [] },
      [mirrorUrl(2027)]: new Response("bad gateway", { status: 502 }),
    });
    const calendar = createHolidayCalendar({ fetch, now: () => FAKE_NOW, dataDir: dir, autoRefresh: false });
    calendars.push(calendar);
    const info = await calendar.refresh();
    expect(info.updatedAt).toBe(FAKE_NOW);
    expect(info.lastError).toContain("2027");
    expect(info.years).toEqual([2024, 2025, 2026, 2027]);
    expect(calendar.day("2026-01-01")).toMatchObject({ holiday: "work", holidayName: "更新元旦" });
    expect(calendar.day("2027-02-06")).toMatchObject({ holiday: "rest", holidayName: "春节" });
    const snapshot = JSON.parse(readFileSync(holidayCachePath(dir), "utf8")) as HolidayCacheSnapshot;
    expect(Object.keys(snapshot.years)).toEqual(["2026"]);
    expect(snapshot.lastError).toContain("2027");
    expect(snapshot.sources).toEqual([HOLIDAY_REMOTE_HOST_RAW]);
  });

  it("now 注入决定刷新年份：跨年时自动拉取下一年（2027→2028）", async () => {
    const laterNow = Date.UTC(2027, 6, 1, 12, 0, 0);
    const doc2028: HolidayCnYear = {
      year: 2028,
      papers: ["https://example.test/2028"],
      days: [
        { name: "元旦", date: "2028-01-01", isOffDay: true },
        { name: "春节", date: "2028-01-26", isOffDay: true },
      ],
    };
    const { fetch, calls } = makeFetch({ [rawUrl(2027)]: updated2027(), [rawUrl(2028)]: doc2028 });
    const calendar = createHolidayCalendar({ fetch, now: () => laterNow, autoRefresh: false });
    calendars.push(calendar);
    const info = await calendar.refresh();
    expect(calls).toEqual([rawUrl(2027), rawUrl(2028)]);
    expect(info.years).toEqual([2024, 2025, 2026, 2027, 2028]);
    expect(info.updatedAt).toBe(laterNow);
    expect(calendar.day("2028-01-01")).toEqual({
      date: "2028-01-01",
      holiday: "rest",
      holidayName: "元旦",
      festivals: [{ name: "元旦", kind: "statutory" }],
    });
    expect(calendar.day("2028-01-25").festivals).toEqual([{ name: "除夕", kind: "traditional" }]);
    expect(calendar.day("2028-01-26")).toEqual({
      date: "2028-01-26",
      holiday: "rest",
      holidayName: "春节",
      festivals: [{ name: "春节", kind: "statutory" }],
    });
    expect(calendar.day("2028-02-29")).toEqual({ date: "2028-02-29", festivals: [] });
  });
});

describe("自动更新调度 / 依赖注入 / 缓存容错", () => {
  it("load 启动自动刷新与每日定时；close 后停止", async () => {
    vi.useFakeTimers();
    const dir = tempDir();
    const { fetch, calls } = makeFetch({ [rawUrl(2026)]: updated2026(), [rawUrl(2027)]: updated2027() });
    const calendar = createHolidayCalendar({
      fetch,
      now: () => FAKE_NOW,
      dataDir: dir,
      autoRefresh: true,
      updateIntervalMs: 60_000,
    });
    calendars.push(calendar);
    const info = await calendar.load();
    expect(info.updatedAt).toBe(FAKE_NOW);
    expect(calls).toEqual([rawUrl(2026), rawUrl(2027)]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toEqual([rawUrl(2026), rawUrl(2027), rawUrl(2026), rawUrl(2027)]);
    calendar.close();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(calls).toHaveLength(4);

    // A HostService instance may be stopped and started again. load() must
    // recreate the timer and perform a fresh check after close().
    await calendar.load();
    expect(calls).toHaveLength(6);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(8);
    calendar.close();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toHaveLength(8);
    vi.useRealTimers();
  });

  it("测试环境未注入 fetch 时默认不联网；fetch:null 显式 refresh 记录 lastError", async () => {
    const dir = tempDir();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const quiet = createHolidayCalendar({ dataDir: dir, now: () => FAKE_NOW });
    calendars.push(quiet);
    const quietInfo = await quiet.load();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(quietInfo.updatedAt).toBe(0);
    expect(quietInfo.sources).toEqual([HOLIDAY_SOURCE_BUILTIN]);
    expect(existsSync(holidayCachePath(dir))).toBe(false);
    fetchSpy.mockRestore();

    const noFetch = createHolidayCalendar({ fetch: null, dataDir: tempDir(), now: () => FAKE_NOW });
    calendars.push(noFetch);
    await noFetch.load();
    const failed = await noFetch.refresh();
    expect(failed.updatedAt).toBe(0);
    expect(failed.lastError).toContain("未配置网络请求");
    expect(failed.years).toEqual([2024, 2025, 2026, 2027]);
    expect(noFetch.day("2027-02-06").holidayName).toBe("春节");
  });

  it("并发 refresh 共享同一次拉取", async () => {
    const { fetch, calls } = makeFetch({ [rawUrl(2026)]: updated2026(), [rawUrl(2027)]: updated2027() });
    const calendar = open({ fetch, now: () => FAKE_NOW });
    await calendar.load();
    const [first, second] = await Promise.all([calendar.refresh(), calendar.refresh()]);
    expect(calls).toEqual([rawUrl(2026), rawUrl(2027)]);
    expect(first).toEqual(second);
    expect(first.updatedAt).toBe(FAKE_NOW);
  });

  it("支持注入 store（对象 / JSON 字符串）；缓存损坏时回退内置数据", async () => {
    let saved: HolidayCacheSnapshot | null = null;
    const memoryStore: HolidayStore = {
      load: () => saved,
      save: (snapshot) => {
        saved = snapshot;
      },
    };
    const { fetch } = makeFetch({ [rawUrl(2026)]: updated2026(), [rawUrl(2027)]: updated2027() });
    const calendar = open({ fetch, now: () => FAKE_NOW, store: memoryStore });
    const info = await calendar.refresh();
    expect(saved).not.toBeNull();
    expect(saved!.version).toBe(1);
    expect(saved!.updatedAt).toBe(FAKE_NOW);
    expect(saved!.years["2026"]!.days.some((day) => day.name === "更新元旦")).toBe(true);
    expect(info.sources).toEqual([HOLIDAY_SOURCE_BUILTIN, HOLIDAY_SOURCE_CACHE, HOLIDAY_REMOTE_HOST_RAW]);

    const jsonStore: HolidayStore = { load: () => JSON.stringify(saved), save: () => {} };
    const restored = open({ store: jsonStore });
    const restoredInfo = await restored.load();
    expect(restoredInfo).toEqual({
      updatedAt: FAKE_NOW,
      years: [2024, 2025, 2026, 2027],
      sources: [HOLIDAY_SOURCE_BUILTIN, HOLIDAY_SOURCE_CACHE, HOLIDAY_REMOTE_HOST_RAW],
    });
    expect(restored.day("2027-06-15")).toMatchObject({ holiday: "rest", holidayName: "更新假期" });

    // 缓存文件损坏 → 忽略并回退内置
    const corruptDir = tempDir();
    writeFileSync(holidayCachePath(corruptDir), "not json", "utf8");
    const corrupt = open({ dataDir: corruptDir });
    const corruptInfo = await corrupt.load();
    expect(corruptInfo).toEqual({ updatedAt: 0, years: [2024, 2025, 2026, 2027], sources: [HOLIDAY_SOURCE_BUILTIN] });
    expect(corrupt.day("2027-02-06").holidayName).toBe("春节");

    // 版本不符 → 忽略
    const versionDir = tempDir();
    writeFileSync(
      holidayCachePath(versionDir),
      JSON.stringify({ version: 2, updatedAt: 5, sources: [], years: { "2027": updated2027() } }),
      "utf8",
    );
    const versionMismatch = open({ dataDir: versionDir });
    expect((await versionMismatch.load()).updatedAt).toBe(0);
    expect(versionMismatch.info().sources).toEqual([HOLIDAY_SOURCE_BUILTIN]);

    // 部分年份缓存损坏 → 保留合法年份，损坏年份回退内置
    const partialDir = tempDir();
    writeFileSync(
      holidayCachePath(partialDir),
      JSON.stringify({
        version: 1,
        updatedAt: 123,
        sources: [HOLIDAY_REMOTE_HOST_RAW],
        years: { "2026": updated2026(), "2027": { year: 2027, papers: [], days: [] } },
      }),
      "utf8",
    );
    const partial = open({ dataDir: partialDir });
    const partialInfo = await partial.load();
    expect(partialInfo.updatedAt).toBe(123);
    expect(partialInfo.years).toEqual([2024, 2025, 2026, 2027]);
    expect(partialInfo.sources).toEqual([HOLIDAY_SOURCE_BUILTIN, HOLIDAY_SOURCE_CACHE, HOLIDAY_REMOTE_HOST_RAW]);
    expect(partial.day("2026-01-01").holidayName).toBe("更新元旦");
    expect(partial.day("2027-02-06").holidayName).toBe("春节");
  });

  it("缺少内置目录时不崩溃，只提供计算出的节日", async () => {
    const logs: string[] = [];
    const calendar = open({ assetsDir: path.join(tempDir(), "missing"), log: (message) => logs.push(message) });
    const info = await calendar.load();
    expect(info).toEqual({ updatedAt: 0, years: [], sources: [] });
    expect(calendar.day("2027-02-06")).toEqual({
      date: "2027-02-06",
      festivals: [{ name: "春节", kind: "statutory" }],
    });
    expect(calendar.day("2027-04-05").festivals).toEqual([{ name: "清明", kind: "statutory" }]);
    expect(logs.some((line) => line.includes("内置节假日数据"))).toBe(true);
  });
});
