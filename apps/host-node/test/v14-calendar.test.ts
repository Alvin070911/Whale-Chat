import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HostService } from "../src/host.js";
import { resolvePaths } from "../src/paths.js";

process.env.WHALE_NO_BRIDGE = "1";
process.env.WHALE_WS_PORT = "0";
process.env.WHALE_MEDIA_PORT = "0";
process.env.WHALE_API_PORT = "0";

const cleanups: Array<{ host: HostService; dir: string }> = [];
afterEach(() => {
  while (cleanups.length) {
    const item = cleanups.pop()!;
    try { item.host.dispose(); } catch { /* ignore */ }
    try { rmSync(item.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function boot(options: ConstructorParameters<typeof HostService>[1] = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "whale-v14-cal-"));
  const host = new HostService(resolvePaths(dir), options);
  host.init();
  cleanups.push({ host, dir });
  const events: Array<{ type: string; data?: any }> = [];
  host.on("event", (event: { type: string; data?: any }) => events.push(event));
  return { host, events };
}

const at = (y: number, m: number, d: number, h = 9, min = 0) => new Date(y, m - 1, d, h, min, 0, 0).getTime();
const morningChats = (events: Array<{ type: string; data?: any }>) => events.filter((e) => e.type === "calendar-chat");

describe("v1.4 日历节日/节气接入", () => {
  it("GET /calendar 形态：区间 days 覆盖春节/调休/情人节，state 同样带 days", () => {
    const { host } = boot();
    const list = host.calendarList("2027-02-01", "2027-02-28");
    expect(list.days).toHaveLength(28);
    const day = (d: string) => list.days.find((item) => item.date === d)!;
    expect(day("2027-02-05").festivals.map((f) => f.name)).toContain("除夕");
    expect(day("2027-02-05").festivals.map((f) => f.name)).not.toContain("春节");
    expect(day("2027-02-06")).toMatchObject({ holiday: "rest", holidayName: "春节" });
    expect(day("2027-02-06").festivals.map((f) => f.name)).toContain("春节");
    expect(day("2027-02-14")).toMatchObject({ holiday: "work", holidayName: "春节" });
    expect(day("2027-02-14").festivals.map((f) => f.name)).toContain("情人节");
    const state = host.calendarState("2027-02-01", "2027-02-28");
    expect(state.days).toEqual(list.days);
    const spring = host.calendarList("2027-04-05", "2027-04-05").days[0]!;
    expect(spring.festivals.some((f) => f.name === "清明" && f.kind === "statutory")).toBe(true);
    const winter = host.calendarList("2027-12-22", "2027-12-22").days[0]!;
    expect(winter.festivals.some((f) => f.name === "冬至" && f.kind === "traditional")).toBe(true);
    expect(host.holidayInfo().years).toEqual(expect.arrayContaining([2024, 2025, 2026, 2027]));
    expect(host.holidayInfo().sources).toContain("内置数据");
  });

  it("节日早报：无日程也发祝福；插件在线发 calendar-chat（festivals 在事件里）", async () => {
    const { host, events } = boot();
    await host.calendarMorningCheck(at(2027, 2, 6));
    const fixed = host.messages.find((m) => m.sender === "dsh" && m.chatId === "ai:default");
    expect(fixed).toBeTruthy();
    expect((fixed!.payload as any).text).toBe("今天是春节，愿你今天过得开心。");

    const pluginCase = boot();
    pluginCase.host.attachPlugin("test");
    await pluginCase.host.calendarMorningCheck(at(2027, 2, 6));
    const event = morningChats(pluginCase.events)[0];
    expect(event?.data).toMatchObject({ kind: "morning", chatId: "ai:default", items: [], festivals: ["春节"] });
    expect(event?.data.fixedText).toContain("今天是春节");
    expect(pluginCase.host.messages.some((m) => m.sender === "dsh" && m.chatId === "ai:default")).toBe(false);
  });

  it("日程 + 节日合并：items 和 festivals 同时进早报；非节日无日程保持旧行为", async () => {
    const { host, events } = boot();
    host.attachPlugin("test");
    host.createCalendarItem({ kind: "event", title: "开会", date: "2027-02-06", startTime: "10:00" });
    await host.calendarMorningCheck(at(2027, 2, 6, 8, 30));
    const event = morningChats(events)[0];
    expect(event?.data.items).toHaveLength(1);
    expect(event?.data.festivals).toEqual(["春节"]);
    expect(event?.data.fixedText).toContain("今天有 1 件事");
    expect(event?.data.fixedText).toContain("今天是春节");

    const normal = boot();
    normal.host.attachPlugin("test");
    await normal.host.calendarMorningCheck(at(2027, 3, 3));
    expect(morningChats(normal.events)).toHaveLength(0);
    expect(normal.host.messages.some((m) => m.sender === "dsh")).toBe(false);
  });

  it("关闭节日祝福：无日程时不再发；早报照常", async () => {
    const { host, events } = boot();
    await host.savePrefs({ calendarFestivalGreetings: false });
    host.attachPlugin("test");
    await host.calendarMorningCheck(at(2027, 2, 6));
    expect(morningChats(events)).toHaveLength(0);
    expect(host.messages.some((m) => m.sender === "dsh" && m.chatId === "ai:default")).toBe(false);
    const normal = boot();
    await normal.host.savePrefs({ calendarFestivalGreetings: false });
    normal.host.attachPlugin("test");
    normal.host.createCalendarItem({ kind: "event", title: "开会", date: "2027-02-06", startTime: "10:00" });
    await normal.host.calendarMorningCheck(at(2027, 2, 6, 9, 30));
    const event = morningChats(normal.events)[0];
    expect(event?.data.items).toHaveLength(1);
    expect(event?.data.festivals).toBeUndefined();
    expect(event?.data.fixedText).not.toContain("春节");
  });
});
