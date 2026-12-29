import { describe, expect, it } from "vitest";
import {
  FESTIVAL_KIND_LABEL,
  dayInfoSummary,
  extraHolidayName,
  festivalNames,
  holidayBadge,
  holidayNameLabel,
  primaryFestival,
  sortFestivals,
} from "../src/calendar-util";
import type { CalendarDayInfo } from "../src/types";

const day = (overrides: Partial<CalendarDayInfo> = {}): CalendarDayInfo => ({
  date: "2027-02-05",
  festivals: [],
  ...overrides,
});

describe("calendar-util 节日/节气展示（v1.4）", () => {
  it("sortFestivals 按 法定 > 传统 > 节气 > 公历 排序并保留同类顺序", () => {
    const sorted = sortFestivals([
      { name: "情人节", kind: "gregorian" },
      { name: "立春", kind: "solarTerm" },
      { name: "除夕", kind: "traditional" },
      { name: "春节", kind: "statutory" },
    ]);
    expect(sorted.map((item) => item.name)).toEqual(["春节", "除夕", "立春", "情人节"]);
    expect(sorted.map((item) => item.kind)).toEqual(["statutory", "traditional", "solarTerm", "gregorian"]);
  });

  it("sortFestivals 去空、同名去重（保留优先级更高的 kind）、未知 kind 归到公历", () => {
    const sorted = sortFestivals([
      { name: " 清明 ", kind: "solarTerm" },
      { name: "清明", kind: "statutory" },
      { name: "", kind: "statutory" },
      { name: "圣诞节", kind: "unknown" as never },
    ]);
    expect(sorted).toEqual([
      { name: "清明", kind: "statutory" },
      { name: "圣诞节", kind: "gregorian" },
    ]);
    expect(sortFestivals(undefined)).toEqual([]);
    expect(sortFestivals(null)).toEqual([]);
  });

  it("primaryFestival 取优先级最高的一项", () => {
    expect(
      primaryFestival(
        day({
          festivals: [
            { name: "情人节", kind: "gregorian" },
            { name: "春节", kind: "statutory" },
            { name: "除夕", kind: "traditional" },
          ],
        }),
      ),
    ).toEqual({ name: "春节", kind: "statutory" });
    // 真实 host 数据：2/5 是除夕（traditional）+ 春节假期（holidayName）；2/6 才是春节 statutory
    expect(
      primaryFestival(
        day({
          festivals: [
            { name: "除夕", kind: "traditional" },
            { name: "情人节", kind: "gregorian" },
          ],
          holiday: "rest",
          holidayName: "春节",
        }),
      ),
    ).toEqual({ name: "除夕", kind: "traditional" });
    expect(primaryFestival(day({ festivals: [{ name: "立春", kind: "solarTerm" }] }))).toEqual({
      name: "立春",
      kind: "solarTerm",
    });
  });

  it("primaryFestival 没有节日时用官方假期名兜底（春节假期中间几天 / 调休上班日）", () => {
    expect(primaryFestival(day({ holiday: "rest", holidayName: "春节" }))).toEqual({ name: "春节", kind: "statutory" });
    expect(primaryFestival(day({ holiday: "work", holidayName: "春节" }))).toEqual({ name: "春节", kind: "statutory" });
    expect(primaryFestival(day())).toBeNull();
    expect(primaryFestival(null)).toBeNull();
  });

  it("holidayBadge 返回休/班角标与悬停说明", () => {
    expect(holidayBadge(day({ holiday: "rest", holidayName: "春节" }))).toEqual({ kind: "rest", label: "休", title: "春节：放假" });
    expect(holidayBadge(day({ holiday: "work", holidayName: "春节" }))).toEqual({ kind: "work", label: "班", title: "春节：调休上班" });
    expect(holidayBadge(day({ holiday: "rest" }))?.title).toBe("放假");
    expect(holidayBadge(day())).toBeNull();
    expect(holidayBadge(null)).toBeNull();
  });

  it("holidayNameLabel 区分假期与调休", () => {
    expect(holidayNameLabel(day({ holiday: "rest", holidayName: "春节" }))).toBe("春节假期");
    expect(holidayNameLabel(day({ holiday: "work", holidayName: "春节" }))).toBe("春节调休");
    expect(holidayNameLabel(day())).toBe("");
    expect(holidayNameLabel(null)).toBe("");
  });

  it("extraHolidayName 只在节日没覆盖同名假期时返回「假期/调休」标签", () => {
    // 官方名与节日名完全一致：不重复展示
    expect(extraHolidayName(day({ festivals: [{ name: "春节", kind: "statutory" }], holiday: "rest", holidayName: "春节" }))).toBe("");
    // 官方名带「节」后缀，与节日名归一后一致：不重复展示（真实数据 4/5 清明/清明节）
    expect(extraHolidayName(day({ festivals: [{ name: "清明", kind: "statutory" }], holiday: "rest", holidayName: "清明节" }))).toBe("");
    // 除夕当天属于春节假期：展示「春节假期」
    expect(
      extraHolidayName(day({ festivals: [{ name: "除夕", kind: "traditional" }], holiday: "rest", holidayName: "春节" })),
    ).toBe("春节假期");
    // 情人节调休上班：展示「春节调休」
    expect(
      extraHolidayName(day({ festivals: [{ name: "情人节", kind: "gregorian" }], holiday: "work", holidayName: "春节" })),
    ).toBe("春节调休");
    // 假期中间没有节日：展示「春节假期」
    expect(extraHolidayName(day({ holiday: "rest", holidayName: "春节" }))).toBe("春节假期");
    expect(extraHolidayName(day({ holiday: "rest" }))).toBe("");
    expect(extraHolidayName(null)).toBe("");
  });

  it("festivalNames 返回按优先级排序的全部名字", () => {
    expect(
      festivalNames(
        day({
          festivals: [
            { name: "情人节", kind: "gregorian" },
            { name: "春节", kind: "statutory" },
            { name: "除夕", kind: "traditional" },
          ],
        }),
      ),
    ).toEqual(["春节", "除夕", "情人节"]);
  });

  it("dayInfoSummary 汇总全部节日、官方假期安排与休/班", () => {
    expect(
      dayInfoSummary(
        day({
          festivals: [
            { name: "春节", kind: "statutory" },
            { name: "除夕", kind: "traditional" },
          ],
          holiday: "rest",
          holidayName: "春节",
        }),
      ),
    ).toBe("春节、除夕 · 休");
    expect(
      dayInfoSummary(day({ festivals: [{ name: "清明", kind: "statutory" }], holiday: "rest", holidayName: "清明节" })),
    ).toBe("清明 · 休");
    expect(
      dayInfoSummary(day({ festivals: [{ name: "春节", kind: "statutory" }], holiday: "work", holidayName: "春节" })),
    ).toBe("春节 · 班");
    // 真实 host 数据形态：2/5 除夕 + 春节假期；2/7 无节日只有假期；2/14 情人节 + 春节调休
    expect(
      dayInfoSummary(day({ festivals: [{ name: "除夕", kind: "traditional" }], holiday: "rest", holidayName: "春节" })),
    ).toBe("除夕 · 春节假期 · 休");
    expect(dayInfoSummary(day({ holiday: "rest", holidayName: "春节" }))).toBe("春节假期 · 休");
    expect(dayInfoSummary(day({ holiday: "work", holidayName: "春节" }))).toBe("春节调休 · 班");
    expect(
      dayInfoSummary(day({ festivals: [{ name: "情人节", kind: "gregorian" }], holiday: "work", holidayName: "春节" })),
    ).toBe("情人节 · 春节调休 · 班");
    expect(dayInfoSummary(day({ festivals: [{ name: "立春", kind: "solarTerm" }] }))).toBe("立春");
    expect(dayInfoSummary(day())).toBe("");
    expect(dayInfoSummary(null)).toBe("");
  });

  it("节日类型文案齐全", () => {
    expect(FESTIVAL_KIND_LABEL.statutory).toBe("法定节假日");
    expect(FESTIVAL_KIND_LABEL.traditional).toBe("传统节日");
    expect(FESTIVAL_KIND_LABEL.solarTerm).toBe("节气");
    expect(FESTIVAL_KIND_LABEL.gregorian).toBe("公历节日");
  });
});
