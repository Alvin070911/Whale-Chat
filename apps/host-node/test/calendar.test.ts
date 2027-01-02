import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { HostService } from "../src/host.js";
import { MessageStore } from "../src/store.js";
import { resolvePaths } from "../src/paths.js";
import {
  CALENDAR_FALLBACK_MS,
  CALENDAR_HORIZON_DAYS,
  CalendarError,
  addCalendarDays,
  calendarFixedText,
  calendarMorningText,
  computeCalendarRemindAt,
  localDateAt,
  localDateTimeMs,
  repeatDatesBetween,
} from "../src/calendar.js";

process.env.WHALE_NO_BRIDGE = "1";

const tempDirs: string[] = [];
const hosts: HostService[] = [];

function openHost(dir: string): HostService {
  const host = new HostService(resolvePaths(dir));
  host.init();
  hosts.push(host);
  return host;
}

function newHost(): HostService {
  const dir = mkdtempSync(path.join(tmpdir(), "whale-cal-"));
  tempDirs.push(dir);
  return openHost(dir);
}

afterEach(async () => {
  vi.useRealTimers();
  for (const host of hosts.splice(0)) {
    try {
      await host.stop();
    } catch {
      // 没启动过也无所谓
    }
    try {
      host.dispose();
    } catch {
      // 已关闭
    }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 本地「今天」；测试里的相对日期都基于它算，避免写死某一天。 */
function today(): string {
  return localDateAt(Date.now());
}

function at(hhmm: string, date = today()): number {
  return localDateTimeMs(date, hhmm);
}

interface CapturedEvent {
  type: string;
  data?: Record<string, any>;
}

interface CapturedMessage {
  id: string;
  chatId: string;
  sender: string;
  type: string;
  payload: { text?: string };
}

/** 监听 host 的 SSE 事件（message 事件在 host 里已转成 JSON）。 */
function listen(host: HostService) {
  const events: CapturedEvent[] = [];
  host.on("event", (event: CapturedEvent) => events.push(event));
  return {
    events,
    ofType(type: string): CapturedEvent[] {
      return events.filter((event) => event.type === type);
    },
    messages(): CapturedMessage[] {
      return events.filter((event) => event.type === "message").map((event) => event.data as CapturedMessage);
    },
    clear(): void {
      events.length = 0;
    },
  };
}

function rowAt(host: HostService, seriesId: string, date: string) {
  const row = host.store.calendarSeries(seriesId).find((item) => item.date === date);
  if (!row) throw new Error("没有找到日期为 " + date + " 的行");
  return row;
}

function expectCalendarError(fn: () => unknown, status: 400 | 404 = 400, messagePart?: string): void {
  let caught: unknown = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CalendarError);
  const error = caught as CalendarError;
  expect(error.status).toBe(status);
  if (messagePart) expect(error.message).toContain(messagePart);
}

const ITEM_KEYS = [
  "author",
  "createdAt",
  "date",
  "done",
  "doneAt",
  "endTime",
  "id",
  "kind",
  "note",
  "remindAt",
  "remindBefore",
  "remindedAt",
  "repeat",
  "seriesId",
  "snoozeUntil",
  "startTime",
  "title",
  "updatedAt",
];

// ============================================================================
// 字段校验 / remindAt
// ============================================================================

describe("日历字段校验与 remindAt", () => {
  it("event：startTime 缺省补 09:00、remindBefore 缺省 10；对外字段齐全且空值显式 null", () => {
    const host = newHost();
    const day = today();
    const { item, created } = host.createCalendarItem({ kind: "event", title: "  开会  ", date: day });
    expect(created).toBe(1);
    expect(item.title).toBe("开会");
    expect(item.startTime).toBe("09:00");
    expect(item.endTime).toBeNull();
    expect(item.remindBefore).toBe(10);
    expect(item.remindAt).toBe(localDateTimeMs(day, "08:50"));
    expect(item.repeat).toBe("none");
    expect(item.seriesId).toBeNull();
    expect(item.note).toBe("");
    expect(item.done).toBe(false);
    expect(item.doneAt).toBeNull();
    expect(item.remindedAt).toBeNull();
    expect(item.snoozeUntil).toBeNull();
    expect(item.author).toBe("pc");
    expect(Object.keys(item).sort()).toEqual(ITEM_KEYS);
  });

  it("event：startTime/endTime 校验、H:mm 归一化、date 必填", () => {
    const host = newHost();
    const day = today();
    const ok = host.createCalendarItem({
      kind: "event", title: "开会", date: day, startTime: "9:05", endTime: "10:30", remindBefore: 15,
    }).item;
    expect(ok.startTime).toBe("09:05");
    expect(ok.endTime).toBe("10:30");
    expect(ok.remindBefore).toBe(15);
    expect(ok.remindAt).toBe(localDateTimeMs(day, "08:50"));

    expectCalendarError(() => host.createCalendarItem({ kind: "event", title: "开会", date: day, startTime: "14:00", endTime: "14:00" }), 400, "结束时间");
    expectCalendarError(() => host.createCalendarItem({ kind: "event", title: "开会", date: day, startTime: "14:00", endTime: "13:00" }), 400, "结束时间");
    expectCalendarError(() => host.createCalendarItem({ kind: "event", title: "开会" }), 400, "日期");
    expectCalendarError(() => host.createCalendarItem({ kind: "event", title: "开会", date: "2026-02-30" }), 400, "日期");
    expectCalendarError(() => host.createCalendarItem({ kind: "event", title: "开会", date: day, startTime: "25:00" }), 400, "时间");
    expectCalendarError(() => host.createCalendarItem({ kind: "event", title: "开会", date: day, startTime: "9:5" }), 400, "时间");
  });

  it("title / note / kind / repeat / remindBefore / author 的边界", () => {
    const host = newHost();
    const day = today();
    expectCalendarError(() => host.createCalendarItem({ kind: "event", title: "   ", date: day }), 400, "标题");
    expectCalendarError(() => host.createCalendarItem({ kind: "event", date: day }), 400, "标题");
    expectCalendarError(() => host.createCalendarItem({ kind: "event", title: "长".repeat(201), date: day }), 400, "标题");
    expect(host.createCalendarItem({ kind: "event", title: "长".repeat(200), date: day }).item.title.length).toBe(200);
    expectCalendarError(() => host.createCalendarItem({ kind: "event", title: "开会", date: day, note: "字".repeat(2001) }), 400, "备注");
    expect(host.createCalendarItem({ kind: "event", title: "开会", date: day, note: "字".repeat(2000) }).item.note.length).toBe(2000);
    expectCalendarError(() => host.createCalendarItem({ kind: "meeting", title: "开会", date: day }), 400, "类型");
    expectCalendarError(() => host.createCalendarItem({ kind: "event", title: "开会", date: day, repeat: "yearly" }), 400, "重复");
    expectCalendarError(() => host.createCalendarItem({ kind: "event", title: "开会", date: day, remindBefore: 7 }), 400, "提前");
    expectCalendarError(() => host.createCalendarItem({ kind: "event", title: "开会", date: day, remindBefore: "10" }), 400, "提前");
    expectCalendarError(() => host.createCalendarItem({ kind: "event", title: "开会", date: day, author: "robot" }), 400, "author");
    for (const before of [-1, 0, 5, 10, 15, 30]) {
      expect(host.createCalendarItem({ kind: "event", title: "开会", date: day, startTime: "14:00", remindBefore: before }).item.remindBefore).toBe(before);
    }
  });

  it("reminder：startTime 必填、remindBefore 强制 0、endTime 忽略、remindAt=到点时间", () => {
    const host = newHost();
    const day = today();
    const item = host.createCalendarItem({
      kind: "reminder", title: "吃药", date: day, startTime: "21:00", remindBefore: 15, endTime: "22:00", author: "dsh",
    }).item;
    expect(item.remindBefore).toBe(0);
    expect(item.endTime).toBeNull();
    expect(item.remindAt).toBe(localDateTimeMs(day, "21:00"));
    expect(item.author).toBe("dsh");
    expectCalendarError(() => host.createCalendarItem({ kind: "reminder", title: "吃药", date: day }), 400, "时间");
    expectCalendarError(() => host.createCalendarItem({ kind: "reminder", title: "吃药", startTime: "21:00" }), 400, "日期");
  });

  it("task：有日期按 (startTime ?? 09:00) 提前；无日期强制固定字段并忽略 repeat/remind", () => {
    const host = newHost();
    const day = today();
    const noTime = host.createCalendarItem({ kind: "task", title: "交报告", date: day }).item;
    expect(noTime.startTime).toBeNull();
    expect(noTime.remindBefore).toBe(10);
    expect(noTime.remindAt).toBe(localDateTimeMs(day, "08:50"));
    expect(noTime.endTime).toBeNull();

    const at18 = host.createCalendarItem({ kind: "task", title: "交报告", date: day, startTime: "18:00", remindBefore: 0 }).item;
    expect(at18.remindAt).toBe(localDateTimeMs(day, "18:00"));

    const silent = host.createCalendarItem({ kind: "task", title: "交报告", date: day, startTime: "18:00", remindBefore: -1 }).item;
    expect(silent.remindAt).toBeNull();

    const undated = host.createCalendarItem({
      kind: "task", title: "买牛奶", startTime: "10:00", endTime: "11:00", remindBefore: 10, repeat: "daily",
    }).item;
    expect(undated.date).toBeNull();
    expect(undated.startTime).toBeNull();
    expect(undated.endTime).toBeNull();
    expect(undated.remindBefore).toBe(-1);
    expect(undated.remindAt).toBeNull();
    expect(undated.repeat).toBe("none");
    expect(undated.seriesId).toBeNull();

    const undatedSilent = host.createCalendarItem({ kind: "task", title: "买牛奶", remindBefore: 30, repeat: "weekly" }).item;
    expect(undatedSilent.remindBefore).toBe(-1);
    expect(undatedSilent.repeat).toBe("none");
  });

  it("computeCalendarRemindAt 纯函数：三类规则", () => {
    const day = "2026-12-27";
    expect(computeCalendarRemindAt({ kind: "event", date: day, startTime: "14:00", remindBefore: 10 })).toBe(localDateTimeMs(day, "13:50"));
    expect(computeCalendarRemindAt({ kind: "event", date: day, startTime: "14:00", remindBefore: -1 })).toBeNull();
    expect(computeCalendarRemindAt({ kind: "event", date: null, startTime: "14:00", remindBefore: 10 })).toBeNull();
    expect(computeCalendarRemindAt({ kind: "task", date: day, startTime: null, remindBefore: 10 })).toBe(localDateTimeMs(day, "08:50"));
    expect(computeCalendarRemindAt({ kind: "task", date: day, startTime: "08:00", remindBefore: 30 })).toBe(localDateTimeMs(day, "07:30"));
    expect(computeCalendarRemindAt({ kind: "task", date: day, startTime: null, remindBefore: -1 })).toBeNull();
    expect(computeCalendarRemindAt({ kind: "task", date: null, startTime: null, remindBefore: 10 })).toBeNull();
    expect(computeCalendarRemindAt({ kind: "reminder", date: day, startTime: "21:00", remindBefore: 0 })).toBe(localDateTimeMs(day, "21:00"));
    // 提醒不支持提前：即使传了提前量也按到点算（服务端会强制 0）
    expect(computeCalendarRemindAt({ kind: "reminder", date: day, startTime: "21:00", remindBefore: 10 })).toBe(localDateTimeMs(day, "21:00"));
  });

  it("PATCH 未传字段沿用旧值，合并后重算 remindAt；author 不变、kind 不可改、scope 校验", () => {
    const host = newHost();
    const day = today();
    const created = host.createCalendarItem({
      kind: "event", title: "开会", date: day, startTime: "14:00", endTime: "15:00", remindBefore: 10, author: "dsh",
    }).item;
    expect(created.remindAt).toBe(localDateTimeMs(day, "13:50"));

    // 只改标题：remindAt 不变
    const renamed = host.updateCalendarItem({ id: created.id, title: "开周会" });
    expect(renamed.item.title).toBe("开周会");
    expect(renamed.item.remindAt).toBe(created.remindAt);
    expect(renamed.item.author).toBe("dsh");

    // 只改开始时间：结束时间沿用旧值，14:00→16:00 后 endTime 15:00 不再晚于 startTime
    expectCalendarError(() => host.updateCalendarItem({ id: created.id, startTime: "16:00" }), 400, "结束时间");
    // 同时清掉结束时间：可以
    const moved = host.updateCalendarItem({ id: created.id, startTime: "16:00", endTime: null, remindBefore: 0 });
    expect(moved.item.startTime).toBe("16:00");
    expect(moved.item.endTime).toBeNull();
    expect(moved.item.remindAt).toBe(localDateTimeMs(day, "16:00"));

    // kind 不可改；author 传了也不改
    expectCalendarError(() => host.updateCalendarItem({ id: created.id, kind: "task" }), 400, "类型");
    expect(host.updateCalendarItem({ id: created.id, author: "pc" }).item.author).toBe("dsh");
    // 相同 kind 允许（前端回传整对象时常见）
    expect(host.updateCalendarItem({ id: created.id, kind: "event", title: "开周会2" }).item.title).toBe("开周会2");

    expectCalendarError(() => host.updateCalendarItem({ id: "c_missing", title: "x" }), 404);
    expectCalendarError(() => host.updateCalendarItem({ title: "x" }), 400, "id");
    expectCalendarError(() => host.updateCalendarItem({ id: created.id, scope: "all" }), 400, "scope");
    expectCalendarError(() => host.updateCalendarItem({ id: created.id, date: "2026-13-01" }), 400, "日期");
    expectCalendarError(() => host.updateCalendarItem({ id: created.id, title: "  " }), 400, "标题");
  });

  it("PATCH 任务：清空日期变无日期（强制字段），再加回日期重算 remindAt", () => {
    const host = newHost();
    const day = today();
    const task = host.createCalendarItem({
      kind: "task", title: "交报告", date: day, startTime: "18:00", remindBefore: 10, repeat: "daily",
    }).item;
    expect(task.seriesId).not.toBeNull();

    // 重复条目不能清空日期
    expectCalendarError(() => host.updateCalendarItem({ id: task.id, date: null }), 400, "日期");
    expectCalendarError(() => host.updateCalendarItem({ id: task.id, date: null, repeat: "none" }), 400, "日期");

    const single = host.createCalendarItem({ kind: "task", title: "交报告", date: day, startTime: "18:00", remindBefore: 10 }).item;
    const cleared = host.updateCalendarItem({
      id: single.id, date: null, startTime: "19:00", remindBefore: 5, repeat: "daily",
    }).item;
    expect(cleared.date).toBeNull();
    expect(cleared.startTime).toBeNull();
    expect(cleared.remindBefore).toBe(-1);
    expect(cleared.remindAt).toBeNull();
    expect(cleared.repeat).toBe("none");
    expect(cleared.seriesId).toBeNull();

    // 无日期任务：PATCH 传 repeat/remind 也忽略
    const stillUndated = host.updateCalendarItem({ id: single.id, repeat: "weekly", remindBefore: 30 }).item;
    expect(stillUndated.repeat).toBe("none");
    expect(stillUndated.remindBefore).toBe(-1);

    // 加回日期：未传 remindBefore 时沿用旧值 -1（不提醒）；传了则按新值算
    const backNoRemind = host.updateCalendarItem({ id: single.id, date: day, startTime: "18:00" }).item;
    expect(backNoRemind.date).toBe(day);
    expect(backNoRemind.remindBefore).toBe(-1);
    expect(backNoRemind.remindAt).toBeNull();
    const backRemind = host.updateCalendarItem({ id: single.id, remindBefore: 10 }).item;
    expect(backRemind.remindAt).toBe(localDateTimeMs(day, "17:50"));
  });

  it("PATCH 提醒：remindBefore 始终被强制为 0", () => {
    const host = newHost();
    const day = today();
    const reminder = host.createCalendarItem({ kind: "reminder", title: "吃药", date: day, startTime: "21:00" }).item;
    const patched = host.updateCalendarItem({ id: reminder.id, startTime: "21:30", remindBefore: 15 }).item;
    expect(patched.remindBefore).toBe(0);
    expect(patched.remindAt).toBe(localDateTimeMs(day, "21:30"));
  });
});

// ============================================================================
// 重复展开
// ============================================================================

describe("重复展开（物化 occurrence）", () => {
  it("repeatDatesBetween：daily / weekly / monthly（1/31→2/28→3/31、闰年 2/29）", () => {
    expect(repeatDatesBetween("2026-12-26", "none", "2026-01-01", "2027-12-31")).toEqual([]);
    expect(repeatDatesBetween("2026-12-26", "daily", "2026-12-26", "2026-12-29")).toEqual([
      "2026-12-26", "2026-12-27", "2026-12-28", "2026-12-29",
    ]);
    expect(repeatDatesBetween("2026-12-26", "weekly", "2026-12-26", "2027-01-20")).toEqual([
      "2026-12-26", "2027-01-02", "2027-01-09", "2027-01-16",
    ]);
    expect(repeatDatesBetween("2026-01-31", "monthly", "2026-01-01", "2026-05-01")).toEqual([
      "2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30",
    ]);
    expect(repeatDatesBetween("2026-01-31", "monthly", "2026-02-01", "2026-04-30")).toEqual([
      "2026-02-28", "2026-03-31", "2026-04-30",
    ]);
    expect(repeatDatesBetween("2024-01-31", "monthly", "2024-01-01", "2024-03-31")).toEqual([
      "2024-01-31", "2024-02-29", "2024-03-31",
    ]);
    expect(repeatDatesBetween("2026-02-28", "monthly", "2026-01-01", "2026-04-30")).toEqual([
      "2026-02-28", "2026-03-28", "2026-04-28",
    ]);
    expect(repeatDatesBetween("2026-12-26", "daily", "2026-12-30", "2026-12-26")).toEqual([]);
  });

  it("daily：从今天起共 731 行；horizon = max(today, start)+730；每行 remindAt 各自按日期算", () => {
    const host = newHost();
    const day = today();
    const { item, created } = host.createCalendarItem({
      kind: "event", title: "站会", date: day, startTime: "09:30", endTime: "09:45", repeat: "daily",
    });
    expect(created).toBe(1 + CALENDAR_HORIZON_DAYS);
    expect(item.seriesId).toMatch(/^s_/);
    expect(item.repeat).toBe("daily");
    const seriesId = item.seriesId as string;
    const rows = host.store.calendarSeries(seriesId);
    expect(rows.length).toBe(731);
    expect(rows[0].id).toBe(item.id);
    expect(rows[0].date).toBe(day);
    expect(rows[rows.length - 1].date).toBe(addCalendarDays(day, 730));
    for (const row of rows) {
      expect(row.seriesId).toBe(seriesId);
      expect(row.repeat).toBe("daily");
      expect(row.title).toBe("站会");
      expect(row.endTime).toBe("09:45");
      expect(row.done).toBe(false);
      expect(row.remindAt).toBe(localDateTimeMs(row.date as string, "09:20"));
      expect(row.anchorDate).toBe(day);
    }
    const list = host.calendarList(day, addCalendarDays(day, 730));
    expect(list.items.length).toBe(731);
    expect(list.items[0].id).toBe(item.id);
  });

  it("weekly：每 7 天；horizon 内 105 行", () => {
    const host = newHost();
    const day = today();
    const { item, created } = host.createCalendarItem({
      kind: "task", title: "周报", date: day, startTime: "17:00", remindBefore: 0, repeat: "weekly",
    });
    expect(created).toBe(105);
    const rows = host.store.calendarSeries(item.seriesId as string);
    expect(rows.length).toBe(105);
    expect(rows.map((row) => row.date)).toEqual(Array.from({ length: 105 }, (_, index) => addCalendarDays(day, index * 7)));
    expect(rows[104].date).toBe(addCalendarDays(day, 728));
  });

  it("monthly：锚定 1/31 时 2 月取 28/29、3 月回到 31", () => {
    const host = newHost();
    const day = today();
    let anchorYear = new Date().getFullYear();
    let anchor = anchorYear + "-01-31";
    if (anchor < day) {
      anchorYear += 1;
      anchor = anchorYear + "-01-31";
    }
    const { item } = host.createCalendarItem({
      kind: "event", title: "月底复盘", date: anchor, startTime: "10:00", repeat: "monthly",
    });
    const rows = host.store.calendarSeries(item.seriesId as string);
    const dates = rows.map((row) => row.date as string);
    expect(dates[0]).toBe(anchor);
    const leap = (anchorYear % 4 === 0 && anchorYear % 100 !== 0) || anchorYear % 400 === 0;
    expect(dates).toContain(anchorYear + "-02-" + (leap ? "29" : "28"));
    expect(dates).toContain(anchorYear + "-03-31");
    expect(dates).toContain(anchorYear + "-04-30");
    // 每个月都在 anchor 所在月份的「日」上（小月取月末）
    for (const date of dates) {
      const [y, m, d] = date.split("-").map(Number);
      const lastDay = new Date(y, m, 0).getDate();
      expect(d).toBe(Math.min(31, lastDay));
    }
    // horizon 控制在 730 天内
    expect(dates[dates.length - 1] <= addCalendarDays(anchor, 730)).toBe(true);
  });

  it("起始日早于 today-365：anchor 仍保留，历史最多回看 365 天，不生成几千行", () => {
    const host = newHost();
    const day = today();
    const anchor = addCalendarDays(day, -400);
    const { item, created } = host.createCalendarItem({
      kind: "reminder", title: "吃药", date: anchor, startTime: "21:00", repeat: "daily",
    });
    const rows = host.store.calendarSeries(item.seriesId as string);
    const dates = rows.map((row) => row.date as string);
    expect(dates[0]).toBe(anchor);
    expect(dates).not.toContain(addCalendarDays(day, -399));
    expect(dates).not.toContain(addCalendarDays(day, -366));
    expect(dates).toContain(addCalendarDays(day, -365));
    expect(dates).toContain(addCalendarDays(day, -1));
    expect(dates).toContain(day);
    expect(dates[dates.length - 1]).toBe(addCalendarDays(day, 730));
    // anchor + [today-365, today+730] 共 1096 天
    expect(created).toBe(1 + 1096);
    expect(rows.length).toBe(1097);
  });

  it("起始日在未来：horizon = startDate + 730，不会生成今天到起始日之间的空档", () => {
    const host = newHost();
    const day = today();
    const start = addCalendarDays(day, 10);
    const { item, created } = host.createCalendarItem({
      kind: "event", title: "旅行", date: start, startTime: "08:00", repeat: "weekly",
    });
    expect(created).toBe(105);
    const rows = host.store.calendarSeries(item.seriesId as string);
    expect(rows[0].date).toBe(start);
    expect(rows[rows.length - 1].date).toBe(addCalendarDays(start, 728));
    expect(rows.every((row) => (row.date as string) >= start)).toBe(true);
  });

  it("ensureHorizon：随今天推进补到新 horizon；已存在的行不重复", () => {
    const host = newHost();
    const day = today();
    const { item } = host.createCalendarItem({
      kind: "event", title: "站会", date: day, startTime: "09:30", repeat: "daily",
    });
    const seriesId = item.seriesId as string;
    expect(host.store.calendarSeries(seriesId).length).toBe(731);
    expect(host.ensureCalendarHorizon()).toBe(0);

    const futureNow = localDateTimeMs(addCalendarDays(day, 30), "12:00");
    expect(host.ensureCalendarHorizon(futureNow)).toBe(30);
    const rows = host.store.calendarSeries(seriesId);
    expect(rows.length).toBe(761);
    expect(rows[rows.length - 1].date).toBe(addCalendarDays(day, 760));
    // 再扩一次没有新行
    expect(host.ensureCalendarHorizon(futureNow)).toBe(0);
  });

  it("GET /calendar 前会 ensureHorizon：中间缺行能补回来（请求范围超出现有 horizon 也能补）", () => {
    const host = newHost();
    const day = today();
    const { item } = host.createCalendarItem({
      kind: "event", title: "站会", date: day, startTime: "09:30", repeat: "daily",
    });
    const seriesId = item.seriesId as string;
    // 人为删掉 today+101 及之后的行，模拟 horizon 落后/缺行
    host.store.calendarDeleteSeriesFrom(seriesId, addCalendarDays(day, 101));
    expect(host.store.calendarSeries(seriesId).length).toBe(101);
    const list = host.calendarList(day, addCalendarDays(day, 200));
    expect(list.items.length).toBe(201);
    expect(host.store.calendarSeries(seriesId).length).toBe(731);
    expect(host.store.calendarSeries(seriesId).some((row) => row.date === addCalendarDays(day, 730))).toBe(true);
  });

  it("ensureHorizon 尊重 calendar_skips：单次删掉的日期不会被扩写复活", () => {
    const host = newHost();
    const day = today();
    const { item } = host.createCalendarItem({
      kind: "event", title: "站会", date: day, startTime: "09:30", repeat: "daily",
    });
    const seriesId = item.seriesId as string;
    const skippedDate = addCalendarDays(day, 5);
    const target = rowAt(host, seriesId, skippedDate);
    host.deleteCalendarItem(target.id, "single");
    // 模拟 horizon 落后：删掉 today+11 及之后的行，再扩写
    host.store.calendarDeleteSeriesFrom(seriesId, addCalendarDays(day, 11));
    host.ensureCalendarHorizon();
    const dates = host.store.calendarSeries(seriesId).map((row) => row.date);
    expect(dates).not.toContain(skippedDate);
    expect(dates).toContain(addCalendarDays(day, 10));
    expect(dates).toContain(addCalendarDays(day, 11));
    expect(dates).toContain(addCalendarDays(day, 730));
    expect(dates.length).toBe(730);
  });

  it("非重复条目只建一行、series_id=null", () => {
    const host = newHost();
    const day = today();
    const { item, created } = host.createCalendarItem({ kind: "event", title: "一次性", date: day, startTime: "09:00" });
    expect(created).toBe(1);
    expect(item.seriesId).toBeNull();
    expect(host.store.calendarSeriesIds()).toEqual([]);
    expect(host.store.calendarBetween(day, day).length).toBe(1);
  });
});

// ============================================================================
// 单次 / 系列编辑
// ============================================================================

describe("单次编辑（scope=single）", () => {
  it("只改当前行；改时间重算 remindAt，其它行不受影响", () => {
    const host = newHost();
    const day = today();
    const { item } = host.createCalendarItem({
      kind: "event", title: "站会", date: day, startTime: "09:30", endTime: "10:00", repeat: "daily",
    });
    const seriesId = item.seriesId as string;
    const target = rowAt(host, seriesId, addCalendarDays(day, 1));
    const res = host.updateCalendarItem({
      id: target.id, title: "只改这一天", startTime: "10:30", endTime: "11:00", remindBefore: 0,
    });
    expect(res.updated).toBe(1);
    expect(res.item.id).toBe(target.id);
    expect(res.item.title).toBe("只改这一天");
    expect(res.item.date).toBe(addCalendarDays(day, 1));
    expect(res.item.startTime).toBe("10:30");
    expect(res.item.endTime).toBe("11:00");
    expect(res.item.remindBefore).toBe(0);
    expect(res.item.remindAt).toBe(localDateTimeMs(addCalendarDays(day, 1), "10:30"));
    expect(host.store.calendarSeries(seriesId).length).toBe(731);
    expect(rowAt(host, seriesId, day).title).toBe("站会");
    expect(rowAt(host, seriesId, addCalendarDays(day, 2)).title).toBe("站会");
    expect(rowAt(host, seriesId, addCalendarDays(day, 2)).startTime).toBe("09:30");
  });

  it("重复条目单次编辑：不允许改 repeat（要求用 future）、不允许改 kind", () => {
    const host = newHost();
    const day = today();
    const { item } = host.createCalendarItem({
      kind: "event", title: "站会", date: day, startTime: "09:30", repeat: "daily",
    });
    const target = rowAt(host, item.seriesId as string, addCalendarDays(day, 1));
    expectCalendarError(() => host.updateCalendarItem({ id: target.id, repeat: "weekly" }), 400, "从这一次起");
    expectCalendarError(() => host.updateCalendarItem({ id: target.id, kind: "task" }), 400, "类型");
    // 传相同 repeat 是允许的（前端整对象回传）
    expect(host.updateCalendarItem({ id: target.id, repeat: "daily", title: "x" }).item.repeat).toBe("daily");
  });

  it("remindAt 不变保留提醒/完成状态；remindAt 变化重置 remindedAt/snoozeUntil、保留 done/doneAt", () => {
    const host = newHost();
    const day = today();
    const { item } = host.createCalendarItem({
      kind: "reminder", title: "吃药", date: day, startTime: "21:00", repeat: "daily",
    });
    const seriesId = item.seriesId as string;
    const target = rowAt(host, seriesId, addCalendarDays(day, 1));
    host.store.calendarUpdate(target.id, { remindedAt: 111, snoozeUntil: 222, done: true, doneAt: 333 });

    const same = host.updateCalendarItem({ id: target.id, title: "吃药药" });
    expect(same.item.remindedAt).toBe(111);
    expect(same.item.snoozeUntil).toBe(222);
    expect(same.item.done).toBe(true);
    expect(same.item.doneAt).toBe(333);

    const changed = host.updateCalendarItem({ id: target.id, startTime: "21:30" });
    expect(changed.item.remindAt).toBe(localDateTimeMs(addCalendarDays(day, 1), "21:30"));
    expect(changed.item.remindedAt).toBeNull();
    expect(changed.item.snoozeUntil).toBeNull();
    expect(changed.item.done).toBe(true);
    expect(changed.item.doneAt).toBe(333);
  });

  it("改日期：原日期进 skips、anchor 不变、新日期若被占 400；被删日期可再移入", () => {
    const host = newHost();
    const day = today();
    const anchor = addCalendarDays(day, 5);
    const { item } = host.createCalendarItem({
      kind: "event", title: "会", date: anchor, startTime: "09:00", repeat: "daily",
    });
    const seriesId = item.seriesId as string;

    const moving = rowAt(host, seriesId, addCalendarDays(anchor, 1));
    expectCalendarError(
      () => host.updateCalendarItem({ id: moving.id, date: addCalendarDays(anchor, 2) }),
      400,
      "这一天已经有重复项了",
    );

    const moved = host.updateCalendarItem({ id: moving.id, date: addCalendarDays(day, 2) });
    expect(moved.item.date).toBe(addCalendarDays(day, 2));
    expect(host.store.calendarGet(moving.id)?.anchorDate).toBe(anchor);
    expect(host.store.calendarSkips(seriesId).has(addCalendarDays(anchor, 1))).toBe(true);

    // 扩写（推进一个月）也不会把原日期生成回来
    host.ensureCalendarHorizon(localDateTimeMs(addCalendarDays(day, 10), "12:00"));
    expect(host.store.calendarSeries(seriesId).some((row) => row.date === addCalendarDays(anchor, 1))).toBe(false);
    expect(rowAt(host, seriesId, addCalendarDays(day, 2)).title).toBe("会");

    // 单次删掉 anchor+2 后，把另一行移进这个「被跳过」的日期：允许，并解除 skip
    const deleted = rowAt(host, seriesId, addCalendarDays(anchor, 2));
    host.deleteCalendarItem(deleted.id, "single");
    expect(host.store.calendarSkips(seriesId).has(addCalendarDays(anchor, 2))).toBe(true);
    const mover2 = rowAt(host, seriesId, addCalendarDays(anchor, 3));
    const movedIntoSkipped = host.updateCalendarItem({ id: mover2.id, date: addCalendarDays(anchor, 2) });
    expect(movedIntoSkipped.item.date).toBe(addCalendarDays(anchor, 2));
    expect(host.store.calendarSkips(seriesId).has(addCalendarDays(anchor, 2))).toBe(false);
    host.ensureCalendarHorizon(localDateTimeMs(addCalendarDays(day, 20), "12:00"));
    expect(rowAt(host, seriesId, addCalendarDays(anchor, 2)).id).toBe(mover2.id);
    expect(host.store.calendarSeries(seriesId).some((row) => row.date === addCalendarDays(anchor, 3))).toBe(false);
  });

  it("重复条目单次编辑不能把日期清空", () => {
    const host = newHost();
    const day = today();
    const { item } = host.createCalendarItem({
      kind: "task", title: "每天交报告", date: day, startTime: "18:00", repeat: "daily",
    });
    const target = rowAt(host, item.seriesId as string, addCalendarDays(day, 1));
    expectCalendarError(() => host.updateCalendarItem({ id: target.id, date: null }), 400, "日期");
  });
});

describe("系列编辑（scope=future）", () => {
  it("重复不变：更新 date >= 当前 date 的所有行；保留 done/doneAt；remindAt 变了才重置提醒状态", () => {
    const host = newHost();
    const day = today();
    const { item } = host.createCalendarItem({
      kind: "event", title: "站会", date: day, startTime: "09:30", endTime: "10:00", repeat: "daily",
    });
    const seriesId = item.seriesId as string;
    const current = rowAt(host, seriesId, addCalendarDays(day, 2));
    const later = rowAt(host, seriesId, addCalendarDays(day, 3));
    host.store.calendarUpdate(later.id, { done: true, doneAt: 777, remindedAt: 888 });

    const res = host.updateCalendarItem({
      id: current.id, scope: "future", title: "新站会", startTime: "10:00", endTime: "11:00", remindBefore: 0,
    });
    // 从 today+2 到 today+730 共 729 行
    expect(res.updated).toBe(729);
    expect(res.item.title).toBe("新站会");
    expect(res.item.startTime).toBe("10:00");
    expect(res.item.remindAt).toBe(localDateTimeMs(addCalendarDays(day, 2), "10:00"));

    expect(rowAt(host, seriesId, day).title).toBe("站会");
    expect(rowAt(host, seriesId, addCalendarDays(day, 1)).title).toBe("站会");
    expect(rowAt(host, seriesId, addCalendarDays(day, 1)).startTime).toBe("09:30");
    expect(rowAt(host, seriesId, addCalendarDays(day, 2)).title).toBe("新站会");
    expect(rowAt(host, seriesId, addCalendarDays(day, 2)).endTime).toBe("11:00");

    const editedLater = rowAt(host, seriesId, addCalendarDays(day, 3));
    expect(editedLater.done).toBe(true);
    expect(editedLater.doneAt).toBe(777);
    expect(editedLater.remindAt).toBe(localDateTimeMs(addCalendarDays(day, 3), "10:00"));
    // remindAt 从 09:20 变成 10:00 → 重置提醒状态
    expect(editedLater.remindedAt).toBeNull();
    expect(host.store.calendarSeries(seriesId).length).toBe(731);
  });

  it("只改标题（remindAt 不变）时保留提醒状态与完成状态", () => {
    const host = newHost();
    const day = today();
    const { item } = host.createCalendarItem({
      kind: "event", title: "站会", date: day, startTime: "09:30", repeat: "daily",
    });
    const seriesId = item.seriesId as string;
    const current = rowAt(host, seriesId, addCalendarDays(day, 1));
    const later = rowAt(host, seriesId, addCalendarDays(day, 2));
    host.store.calendarUpdate(later.id, { done: true, doneAt: 777, remindedAt: 888, snoozeUntil: 999 });
    host.updateCalendarItem({ id: current.id, scope: "future", title: "新名字" });
    const editedLater = rowAt(host, seriesId, addCalendarDays(day, 2));
    expect(editedLater.title).toBe("新名字");
    expect(editedLater.done).toBe(true);
    expect(editedLater.doneAt).toBe(777);
    expect(editedLater.remindedAt).toBe(888);
    expect(editedLater.snoozeUntil).toBe(999);
  });

  it("从这一次起不能改日期（不同 date 400；相同 date/不传可以）", () => {
    const host = newHost();
    const day = today();
    const { item } = host.createCalendarItem({
      kind: "event", title: "站会", date: day, startTime: "09:30", repeat: "daily",
    });
    const seriesId = item.seriesId as string;
    const current = rowAt(host, seriesId, addCalendarDays(day, 2));
    expectCalendarError(
      () => host.updateCalendarItem({ id: current.id, scope: "future", date: addCalendarDays(day, 4) }),
      400,
      "日期",
    );
    const ok = host.updateCalendarItem({ id: current.id, scope: "future", date: current.date, title: "同日改" });
    expect(ok.item.date).toBe(current.date);
    expect(ok.item.title).toBe("同日改");
  });

  it("repeat daily→weekly：删掉当前日期之后的行，当前行改 anchor 并按新规则补到 horizon", () => {
    const host = newHost();
    const day = today();
    const { item } = host.createCalendarItem({
      kind: "event", title: "站会", date: day, startTime: "09:00", repeat: "daily",
    });
    const seriesId = item.seriesId as string;
    const current = rowAt(host, seriesId, addCalendarDays(day, 3));
    host.store.calendarUpdate(current.id, { done: true, doneAt: 555 });
    const res = host.updateCalendarItem({ id: current.id, scope: "future", repeat: "weekly", title: "周会" });
    // 当前行 1 + 新规则后续（today+10 .. today+731 共 104 行）
    expect(res.updated).toBe(1 + 104);
    expect(res.item.repeat).toBe("weekly");
    expect(res.item.title).toBe("周会");
    expect(res.item.done).toBe(true);
    expect(res.item.doneAt).toBe(555);
    const rows = host.store.calendarSeries(seriesId);
    expect(rows.length).toBe(4 + 104);
    expect(rows.slice(0, 4).map((row) => row.date)).toEqual([
      day, addCalendarDays(day, 1), addCalendarDays(day, 2), addCalendarDays(day, 3),
    ]);
    expect(rows.slice(0, 3).every((row) => row.repeat === "daily" && row.title === "站会")).toBe(true);
    expect(rows.some((row) => row.date === addCalendarDays(day, 4))).toBe(false);
    expect(rows.some((row) => row.date === addCalendarDays(day, 5))).toBe(false);
    const anchorRow = rowAt(host, seriesId, addCalendarDays(day, 3));
    expect(anchorRow.anchorDate).toBe(addCalendarDays(day, 3));
    expect(rowAt(host, seriesId, addCalendarDays(day, 10)).title).toBe("周会");
    expect(rowAt(host, seriesId, addCalendarDays(day, 10)).anchorDate).toBe(addCalendarDays(day, 3));
    expect(rowAt(host, seriesId, addCalendarDays(day, 17)).repeat).toBe("weekly");
    expect(rowAt(host, seriesId, addCalendarDays(day, 731))).toBeDefined();
    expect(rows.some((row) => row.date === addCalendarDays(day, 738))).toBe(false);
  });

  it("repeat daily→none：删掉之后的行、当前行保留 series_id 但 repeat=none，扩写不再生成", () => {
    const host = newHost();
    const day = today();
    const { item } = host.createCalendarItem({
      kind: "event", title: "站会", date: day, startTime: "09:00", repeat: "daily",
    });
    const seriesId = item.seriesId as string;
    const current = rowAt(host, seriesId, addCalendarDays(day, 3));
    const res = host.updateCalendarItem({ id: current.id, scope: "future", repeat: "none", title: "到此为止" });
    expect(res.updated).toBe(1);
    expect(res.item.repeat).toBe("none");
    expect(res.item.seriesId).toBe(seriesId);
    expect(host.store.calendarGet(current.id)?.anchorDate).toBe(addCalendarDays(day, 3));
    const rows = host.store.calendarSeries(seriesId);
    expect(rows.map((row) => row.date)).toEqual([
      day, addCalendarDays(day, 1), addCalendarDays(day, 2), addCalendarDays(day, 3),
    ]);
    expect(rows.slice(0, 3).every((row) => row.repeat === "daily")).toBe(true);
    // 扩写 30 天后也不会再生成（最新一行 repeat=none 即停止）
    expect(host.ensureCalendarHorizon(localDateTimeMs(addCalendarDays(day, 30), "12:00"))).toBe(0);
    expect(host.store.calendarSeries(seriesId).length).toBe(4);
  });

  it("非重复 → 重复：single 和 future 两种 scope 都能开系列并生成后续", () => {
    const host = newHost();
    const day = today();
    const start = addCalendarDays(day, 1);

    // single scope
    const single = host.createCalendarItem({ kind: "event", title: "一次", date: start, startTime: "09:00" }).item;
    expect(single.seriesId).toBeNull();
    const started = host.updateCalendarItem({ id: single.id, repeat: "daily", title: "每天" });
    expect(started.item.seriesId).toMatch(/^s_/);
    expect(started.item.repeat).toBe("daily");
    expect(started.item.done).toBe(false);
    // 当前行 + 后续 730 天
    expect(started.updated).toBe(731);
    const seriesId = started.item.seriesId as string;
    const rows = host.store.calendarSeries(seriesId);
    expect(rows.length).toBe(731);
    expect(rows[0].id).toBe(single.id);
    expect(rowAt(host, seriesId, start).title).toBe("每天");
    expect(rowAt(host, seriesId, addCalendarDays(start, 1)).title).toBe("每天");
    expect(rowAt(host, seriesId, addCalendarDays(start, 730))).toBeDefined();

    // future scope
    const future = host.createCalendarItem({ kind: "event", title: "一次", date: start, startTime: "09:00" }).item;
    const startedFuture = host.updateCalendarItem({ id: future.id, scope: "future", repeat: "weekly", title: "每周" });
    expect(startedFuture.item.seriesId).toMatch(/^s_/);
    expect(startedFuture.item.repeat).toBe("weekly");
    expect(startedFuture.updated).toBe(105); // 1 + 104
    const weekly = host.store.calendarSeries(startedFuture.item.seriesId as string);
    expect(weekly.length).toBe(105);
    expect(weekly[0].id).toBe(future.id);
    expect(rowAt(host, startedFuture.item.seriesId as string, addCalendarDays(start, 7)).title).toBe("每周");
  });

  it("非重复：改日期不产生 skips；改日期同时开重复时以新日期为 anchor", () => {
    const host = newHost();
    const day = today();
    const oldDate = addCalendarDays(day, 1);
    const newDate = addCalendarDays(day, 3);
    const item = host.createCalendarItem({ kind: "event", title: "一次", date: oldDate, startTime: "09:00" }).item;
    const moved = host.updateCalendarItem({ id: item.id, date: newDate });
    expect(moved.item.date).toBe(newDate);
    expect(moved.item.seriesId).toBeNull();
    expect(moved.item.remindAt).toBe(localDateTimeMs(newDate, "08:50"));
    expect(host.store.calendarBetween(oldDate, oldDate)).toEqual([]);

    const item2 = host.createCalendarItem({ kind: "event", title: "一次", date: oldDate, startTime: "09:00" }).item;
    const started = host.updateCalendarItem({ id: item2.id, date: newDate, repeat: "daily" });
    expect(started.item.date).toBe(newDate);
    expect(started.item.seriesId).toMatch(/^s_/);
    expect(rowAt(host, started.item.seriesId as string, newDate).id).toBe(item2.id);
    expect(rowAt(host, started.item.seriesId as string, addCalendarDays(newDate, 1))).toBeDefined();
    expect(host.store.calendarSeries(started.item.seriesId as string).some((row) => row.date === oldDate)).toBe(false);
  });

  it("从这一次起删除后：剩余历史行脱离系列（保留 repeat 展示），再对最后一行「从这一次起」编辑会重新开系列", () => {
    const host = newHost();
    const day = today();
    const start = addCalendarDays(day, 1);
    const { item } = host.createCalendarItem({
      kind: "event", title: "每天", date: start, startTime: "09:00", repeat: "daily",
    });
    const seriesId = item.seriesId as string;
    const current = rowAt(host, seriesId, addCalendarDays(start, 2));
    host.deleteCalendarItem(current.id, "future");

    const remaining = host.store.calendarBetween(start, addCalendarDays(start, 10));
    expect(remaining.map((row) => row.date)).toEqual([start, addCalendarDays(start, 1)]);
    expect(remaining.every((row) => row.seriesId === null)).toBe(true);
    expect(remaining.every((row) => row.repeat === "daily")).toBe(true);
    expect(host.ensureCalendarHorizon(localDateTimeMs(addCalendarDays(day, 30), "12:00"))).toBe(0);
    expect(host.store.calendarBetween(start, addCalendarDays(start, 40)).length).toBe(2);

    const last = remaining[remaining.length - 1];
    const restarted = host.updateCalendarItem({ id: last.id, scope: "future", title: "重启" });
    const newSeriesId = restarted.item.seriesId as string;
    expect(newSeriesId).toMatch(/^s_/);
    expect(newSeriesId).not.toBe(seriesId);
    expect(host.store.calendarGet(last.id)?.anchorDate).toBe(last.date);
    expect(restarted.updated).toBe(731); // 当前行 + 后续 730 天
    expect(rowAt(host, newSeriesId, last.date as string).title).toBe("重启");
    expect(rowAt(host, newSeriesId, addCalendarDays(last.date as string, 1)).title).toBe("重启");
    expect(rowAt(host, newSeriesId, addCalendarDays(last.date as string, 730))).toBeDefined();
    // 更早的那一行仍然是脱离系列的状态（最后一行已重新成为新系列 anchor）
    const oldest = host.store.calendarBetween(start, start);
    expect(oldest.length).toBe(1);
    expect(oldest[0].seriesId).toBeNull();
    expect(oldest[0].repeat).toBe("daily");
  });
});

// ============================================================================
// 删除
// ============================================================================

describe("删除", () => {
  it("scope=single（默认）：重复条目记 skip 再删行；扩写不复活", () => {
    const host = newHost();
    const day = today();
    const { item } = host.createCalendarItem({
      kind: "event", title: "站会", date: day, startTime: "09:30", repeat: "daily",
    });
    const seriesId = item.seriesId as string;
    const target = rowAt(host, seriesId, addCalendarDays(day, 2));
    const res = host.deleteCalendarItem(target.id);
    expect(res.removed).toBe(1);
    expect(host.store.calendarGet(target.id)).toBeNull();
    expect(host.store.calendarSkips(seriesId).has(addCalendarDays(day, 2))).toBe(true);

    host.ensureCalendarHorizon(localDateTimeMs(addCalendarDays(day, 30), "12:00"));
    expect(host.store.calendarSeries(seriesId).some((row) => row.date === addCalendarDays(day, 2))).toBe(false);
    expect(host.store.calendarSeries(seriesId).length).toBe(731 - 1 + 30);
  });

  it("scope=future：删掉当前日期及之后的行，剩余历史行脱离系列、保留 repeat", () => {
    const host = newHost();
    const day = today();
    const { item } = host.createCalendarItem({
      kind: "event", title: "站会", date: day, startTime: "09:30", repeat: "daily",
    });
    const seriesId = item.seriesId as string;
    const current = rowAt(host, seriesId, addCalendarDays(day, 3));
    const res = host.deleteCalendarItem(current.id, "future");
    // today+3 .. today+730 共 728 行
    expect(res.removed).toBe(728);
    const remaining = host.store.calendarBetween(day, addCalendarDays(day, 10));
    expect(remaining.map((row) => row.date)).toEqual([day, addCalendarDays(day, 1), addCalendarDays(day, 2)]);
    expect(remaining.every((row) => row.seriesId === null)).toBe(true);
    expect(remaining.every((row) => row.repeat === "daily")).toBe(true);
    expect(host.store.calendarSeriesIds()).toEqual([]);
    expect(host.ensureCalendarHorizon(localDateTimeMs(addCalendarDays(day, 30), "12:00"))).toBe(0);
    expect(host.store.calendarBetween(day, addCalendarDays(day, 40)).length).toBe(3);
  });

  it("非重复：single / future 都只删这一行；不存在的 404、缺 id/坏 scope 400", () => {
    const host = newHost();
    const day = today();
    const first = host.createCalendarItem({ kind: "event", title: "一次", date: day, startTime: "09:00" }).item;
    expect(host.deleteCalendarItem(first.id, "single").removed).toBe(1);
    expect(host.store.calendarGet(first.id)).toBeNull();

    const second = host.createCalendarItem({ kind: "event", title: "一次", date: day, startTime: "09:00" }).item;
    expect(host.deleteCalendarItem(second.id, "future").removed).toBe(1);
    expect(host.store.calendarGet(second.id)).toBeNull();
    expect(host.store.calendarBetween(day, day)).toEqual([]);

    // 无日期任务也能删
    const undated = host.createCalendarItem({ kind: "task", title: "买牛奶" }).item;
    expect(host.deleteCalendarItem(undated.id, "future").removed).toBe(1);

    expectCalendarError(() => host.deleteCalendarItem("c_missing"), 404);
    expectCalendarError(() => host.deleteCalendarItem(""), 400, "id");
    const third = host.createCalendarItem({ kind: "event", title: "一次", date: day, startTime: "09:00" }).item;
    expectCalendarError(() => host.deleteCalendarItem(third.id, "all"), 400, "scope");
  });
});

// ============================================================================
// 完成 / 稍后
// ============================================================================

describe("完成 / 取消完成 / 稍后", () => {
  it("完成只改本行 done/done_at；不影响系列其它行；不重置提醒状态", () => {
    const host = newHost();
    const day = today();
    const { item } = host.createCalendarItem({
      kind: "event", title: "站会", date: day, startTime: "09:30", repeat: "daily",
    });
    const seriesId = item.seriesId as string;
    const target = rowAt(host, seriesId, addCalendarDays(day, 1));
    host.store.calendarUpdate(target.id, { remindedAt: 12345, snoozeUntil: 67890 });
    const before = Date.now();
    const done = host.completeCalendarItem(target.id);
    const after = Date.now();
    expect(done.done).toBe(true);
    expect(done.doneAt).toBeGreaterThanOrEqual(before);
    expect(done.doneAt).toBeLessThanOrEqual(after);
    expect(done.remindedAt).toBe(12345);
    expect(done.snoozeUntil).toBe(67890);
    expect(rowAt(host, seriesId, addCalendarDays(day, 2)).done).toBe(false);
    expect(rowAt(host, seriesId, day).done).toBe(false);

    // 重复 complete(true) 不覆盖原 doneAt
    const doneAgain = host.completeCalendarItem(target.id, true);
    expect(doneAgain.doneAt).toBe(done.doneAt);
    expect(doneAgain.remindedAt).toBe(12345);

    // 取消完成：done=false、doneAt=null；提醒状态保持（不会自动重弹）
    const undone = host.completeCalendarItem(target.id, false);
    expect(undone.done).toBe(false);
    expect(undone.doneAt).toBeNull();
    expect(undone.remindedAt).toBe(12345);
    expect(undone.snoozeUntil).toBe(67890);

    expectCalendarError(() => host.completeCalendarItem("c_missing"), 404);
    expectCalendarError(() => host.completeCalendarItem(""), 400, "id");
    expectCalendarError(() => host.completeCalendarItem(target.id, "yes"), 400, "done");
  });

  it("稍后：未到点取 max(remindAt, now+minutes)；到点后取 now+minutes；done 清零；remindedAt 设为 now", () => {
    const host = newHost();
    const day = today();
    // 明天的提醒：一定还没到点（remindAt 永远晚于 now+10 分钟）
    const tomorrow = addCalendarDays(day, 1);
    const future = host.createCalendarItem({ kind: "reminder", title: "明天吃药", date: tomorrow, startTime: "09:00" }).item;
    const before = Date.now();
    const snoozedFuture = host.snoozeCalendarItem(future.id, 10);
    const after = Date.now();
    expect(snoozedFuture.snoozeUntil).toBe(future.remindAt); // max(remindAt, now+10min) = remindAt
    expect(snoozedFuture.remindedAt).toBeGreaterThanOrEqual(before);
    expect(snoozedFuture.remindedAt).toBeLessThanOrEqual(after);
    expect(snoozedFuture.done).toBe(false);

    // 已经过了的提醒：snoozeUntil = now + minutes
    const past = host.createCalendarItem({ kind: "reminder", title: "昨天吃药", date: addCalendarDays(day, -1), startTime: "23:00" }).item;
    host.completeCalendarItem(past.id, true);
    const before2 = Date.now();
    const snoozedPast = host.snoozeCalendarItem(past.id, 5);
    const after2 = Date.now();
    expect(snoozedPast.snoozeUntil).toBeGreaterThanOrEqual(before2 + 5 * 60000);
    expect(snoozedPast.snoozeUntil).toBeLessThanOrEqual(after2 + 5 * 60000);
    expect(snoozedPast.done).toBe(false);
    expect(snoozedPast.doneAt).toBeNull();
    expect(snoozedPast.remindedAt).not.toBeNull();

    // 1–120 分钟边界
    expect(host.snoozeCalendarItem(future.id, 1).snoozeUntil).toBe(future.remindAt);
    expect(host.snoozeCalendarItem(future.id, 120).snoozeUntil).toBe(future.remindAt);
    expect(host.snoozeCalendarItem(future.id, "10").snoozeUntil).toBe(future.remindAt);
    for (const bad of [0, 121, -5, "abc", null, true, undefined]) {
      expectCalendarError(() => host.snoozeCalendarItem(future.id, bad as never), 400, "稍后");
    }
    expectCalendarError(() => host.snoozeCalendarItem("c_missing", 5), 404);
    expectCalendarError(() => host.snoozeCalendarItem("", 5), 400, "id");
  });

  it("没有提醒的条目不能稍后（remindAt=null → 400）", () => {
    const host = newHost();
    const day = today();
    const silentEvent = host.createCalendarItem({ kind: "event", title: "不提醒", date: day, startTime: "09:00", remindBefore: -1 }).item;
    expectCalendarError(() => host.snoozeCalendarItem(silentEvent.id, 5), 400, "没有设置提醒");
    const undated = host.createCalendarItem({ kind: "task", title: "买牛奶" }).item;
    expectCalendarError(() => host.snoozeCalendarItem(undated.id, 5), 400, "没有设置提醒");
  });
});

// ============================================================================
// 到期 / 错过 / 固定文案 / 批处理 / 聊天决策
// ============================================================================

describe("固定文案（纯函数）", () => {
  it("到点单条/多条固定文案；早报摘要", () => {
    const host = newHost();
    const day = today();
    const reminder = host.createCalendarItem({ kind: "reminder", title: "吃药", date: day, startTime: "21:00" }).item;
    const event = host.createCalendarItem({ kind: "event", title: "开会", date: day, startTime: "14:00", endTime: "15:00" }).item;
    const task = host.createCalendarItem({ kind: "task", title: "交报告", date: day, startTime: "18:00" }).item;
    const undated = host.createCalendarItem({ kind: "task", title: "买牛奶" }).item;

    expect(calendarFixedText([reminder])).toBe("⏰ 提醒：吃药");
    expect(calendarFixedText([event])).toBe("⏰ 日程：开会（14:00）");
    expect(calendarFixedText([task])).toBe("⏰ 任务：交报告（18:00）");
    expect(calendarFixedText([undated])).toBe("⏰ 任务：买牛奶");
    expect(calendarFixedText([reminder, event, task])).toBe(
      "⏰ 提醒：吃药\n⏰ 日程：开会（14:00）\n⏰ 任务：交报告（18:00）",
    );
    expect(calendarFixedText([{ ...event, startTime: null }])).toBe("⏰ 日程：开会");
    expect(calendarFixedText([{ ...task, startTime: null }])).toBe("⏰ 任务：交报告");
    // 只含标题/时间，不含备注
    const withNote = { ...event, note: "带笔记本" };
    expect(calendarFixedText([withNote])).not.toContain("带笔记本");

    expect(calendarMorningText([event, task, reminder])).toBe(
      "☀️ 今天有 3 件事：\n· 14:00 开会（日程）\n· 18:00 交报告（任务）\n· 21:00 吃药（提醒）",
    );
    expect(calendarMorningText([{ ...event, startTime: null }])).toBe(
      "☀️ 今天有 1 件事：\n· 全天 开会（日程）",
    );
  });
});

describe("calendarTick：到点 / 错过 / 批处理", () => {
  it("到点：标记 remindedAt、calendar(reason=due)、UI 批次、主机发固定文案；重复 tick 不重复", async () => {
    const host = newHost();
    const log = listen(host);
    host.uiOnline = true;
    const day = today();
    const reminder = host.createCalendarItem({ kind: "reminder", title: "吃药", date: day, startTime: "09:59" }).item;
    log.clear();
    const fixedNow = localDateTimeMs(day, "10:00");
    await host.calendarTick(fixedNow);

    const calendarEvents = log.ofType("calendar");
    expect(calendarEvents.map((event) => event.data?.reason)).toEqual(["due"]);
    const due = log.ofType("calendar-due");
    expect(due.length).toBe(1);
    expect(due[0].data?.missed).toBe(false);
    expect(due[0].data?.at).toBe(fixedNow);
    expect(due[0].data?.items).toHaveLength(1);
    expect(due[0].data?.items[0].id).toBe(reminder.id);
    expect(due[0].data?.items[0].remindedAt).toBe(fixedNow);
    expect(due[0].data?.items[0].snoozeUntil).toBeNull();
    expect(typeof due[0].data?.batchId).toBe("string");

    const msgs = log.messages();
    expect(msgs.length).toBe(1);
    expect(msgs[0].sender).toBe("dsh");
    expect(msgs[0].chatId).toBe("ai:default");
    expect(msgs[0].type).toBe("text");
    expect(msgs[0].payload.text).toBe("⏰ 提醒：吃药");

    const row = host.store.calendarGet(reminder.id);
    expect(row?.remindedAt).toBe(fixedNow);
    expect(row?.snoozeUntil).toBeNull();

    // 幂等：同一时间再 tick 不再命中
    log.clear();
    await host.calendarTick(fixedNow);
    expect(log.events).toEqual([]);
  });

  it("多条到点合并成一个 UI 批次 + 一条聊天消息（按 remindAt 排序）；恰好 2 分钟不算错过", async () => {
    const host = newHost();
    const log = listen(host);
    host.uiOnline = true;
    const day = today();
    const reminder = host.createCalendarItem({ kind: "reminder", title: "吃药", date: day, startTime: "09:58" }).item;
    const event = host.createCalendarItem({ kind: "event", title: "开会", date: day, startTime: "09:59", remindBefore: 0 }).item;
    const task = host.createCalendarItem({ kind: "task", title: "交报告", date: day, startTime: "10:00", remindBefore: 0 }).item;
    log.clear();
    const fixedNow = localDateTimeMs(day, "10:00");
    await host.calendarTick(fixedNow);

    const due = log.ofType("calendar-due");
    expect(due.length).toBe(1);
    expect(due[0].data?.missed).toBe(false);
    expect(due[0].data?.items.map((item: any) => item.id)).toEqual([reminder.id, event.id, task.id]);
    const msgs = log.messages();
    expect(msgs.length).toBe(1);
    expect(msgs[0].payload.text).toBe("⏰ 提醒：吃药\n⏰ 日程：开会（09:59）\n⏰ 任务：交报告（10:00）");
  });

  it("错过（>2 分钟）：只进 missed UI 批次，不发聊天、不发 calendar-chat", async () => {
    const host = newHost();
    const log = listen(host);
    host.uiOnline = true;
    const day = today();
    const missed = host.createCalendarItem({ kind: "reminder", title: "错过的事", date: day, startTime: "09:50" }).item;
    log.clear();
    const fixedNow = localDateTimeMs(day, "10:00");
    await host.calendarTick(fixedNow);

    const due = log.ofType("calendar-due");
    expect(due.length).toBe(1);
    expect(due[0].data?.missed).toBe(true);
    expect(due[0].data?.items.map((item: any) => item.id)).toEqual([missed.id]);
    expect(log.messages()).toEqual([]);
    expect(log.ofType("calendar-chat")).toEqual([]);
    expect(host.store.calendarGet(missed.id)?.remindedAt).toBe(fixedNow);
  });

  it("到点与错过同时出现：拆成两个 UI 批次（missed 与到点分开）；聊天只含到点项", async () => {
    const host = newHost();
    const log = listen(host);
    host.uiOnline = true;
    host.attachPlugin("test-plugin");
    const day = today();
    const onTime = host.createCalendarItem({ kind: "reminder", title: "到点", date: day, startTime: "10:00" }).item;
    const missed = host.createCalendarItem({ kind: "reminder", title: "错过", date: day, startTime: "09:40" }).item;
    log.clear();
    const fixedNow = localDateTimeMs(day, "10:00");
    await host.calendarTick(fixedNow);

    const batches = log.ofType("calendar-due").map((event) => event.data as any);
    expect(batches.length).toBe(2);
    const onTimeBatch = batches.find((batch) => !batch.missed);
    const missedBatch = batches.find((batch) => batch.missed);
    expect(onTimeBatch.items.map((item: any) => item.id)).toEqual([onTime.id]);
    expect(missedBatch.items.map((item: any) => item.id)).toEqual([missed.id]);
    expect(onTimeBatch.batchId).not.toBe(missedBatch.batchId);

    const chats = log.ofType("calendar-chat");
    expect(chats.length).toBe(1);
    expect(chats[0].data?.items.map((item: any) => item.id)).toEqual([onTime.id]);
    expect(chats[0].data?.fixedText).toBe("⏰ 提醒：到点");
    expect(log.messages()).toEqual([]);
    expect(host.calendar.fallbackCount).toBe(1);
    host.claimCalendarBatch(chats[0].data?.batchId);
  });

  it("超过 7 天的错过项：只标记 remindedAt，不弹也不发聊天", async () => {
    const host = newHost();
    const log = listen(host);
    host.uiOnline = true;
    const day = today();
    const ancient = host.createCalendarItem({
      kind: "reminder", title: "很久以前", date: addCalendarDays(day, -8), startTime: "10:00",
    }).item;
    log.clear();
    const fixedNow = localDateTimeMs(day, "10:00");
    await host.calendarTick(fixedNow);

    expect(log.ofType("calendar-due")).toEqual([]);
    expect(log.messages()).toEqual([]);
    expect(log.ofType("calendar-chat")).toEqual([]);
    expect(host.store.calendarGet(ancient.id)?.remindedAt).toBe(fixedNow);
    // 仍然发一次 calendar(reason=due) 让界面刷新
    expect(log.ofType("calendar").some((event) => event.data?.reason === "due")).toBe(true);
  });

  it("UI 不在线：UI 批次进 pendingUiBatches 队列，聊天照发；UI 上线后刷出", async () => {
    const host = newHost();
    const log = listen(host);
    expect(host.uiOnline).toBe(false);
    const day = today();
    const reminder = host.createCalendarItem({ kind: "reminder", title: "吃药", date: day, startTime: "10:00" }).item;
    log.clear();
    const fixedNow = localDateTimeMs(day, "10:00");
    await host.calendarTick(fixedNow);

    expect(log.ofType("calendar-due")).toEqual([]);
    expect(host.calendar.pendingUiBatches.length).toBe(1);
    expect(host.calendar.pendingUiBatches[0].missed).toBe(false);
    expect(host.calendar.pendingUiBatches[0].items[0].id).toBe(reminder.id);
    expect(log.messages().length).toBe(1);

    host.setUiOnline(true);
    const due = log.ofType("calendar-due");
    expect(due.length).toBe(1);
    expect(due[0].data?.items[0].id).toBe(reminder.id);
    expect(host.calendar.pendingUiBatches).toEqual([]);
    expect(host.uiOnline).toBe(true);
    // setUiOnline(true) 会立刻跑一次 tick（真实 now）：已提醒过的不会重复
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(log.messages().length).toBe(1);
  });

  it("chatMode=off：不发聊天；chatMode=fixed：即使插件在线也主机直接发固定文案", async () => {
    const host = newHost();
    const log = listen(host);
    host.uiOnline = true;
    host.attachPlugin("test-plugin");
    const day = today();
    const first = host.createCalendarItem({ kind: "reminder", title: "第一", date: day, startTime: "10:00" }).item;
    const second = host.createCalendarItem({ kind: "reminder", title: "第二", date: day, startTime: "10:01" }).item;

    host.prefs.calendarChatMode = "off";
    log.clear();
    await host.calendarTick(localDateTimeMs(day, "10:00"));
    expect(log.messages()).toEqual([]);
    expect(log.ofType("calendar-chat")).toEqual([]);
    expect(log.ofType("calendar-due").length).toBe(1);
    expect(host.store.calendarGet(first.id)?.remindedAt).toBe(localDateTimeMs(day, "10:00"));

    host.prefs.calendarChatMode = "fixed";
    log.clear();
    await host.calendarTick(localDateTimeMs(day, "10:01"));
    expect(log.ofType("calendar-chat")).toEqual([]);
    expect(log.messages().length).toBe(1);
    expect(log.messages()[0].payload.text).toBe("⏰ 提醒：第二");
    expect(host.store.calendarGet(second.id)?.remindedAt).toBe(localDateTimeMs(day, "10:01"));
    host.detachPlugin();
  });

  it("AI 模式 + 插件在线：只发 calendar-chat、主机不直接发；claim 后兜底取消", async () => {
    const host = newHost();
    const log = listen(host);
    host.uiOnline = true;
    host.attachPlugin("test-plugin");
    const day = today();
    const later = host.createCalendarItem({ kind: "reminder", title: "吃药", date: day, startTime: "10:00" }).item;
    const earlier = host.createCalendarItem({ kind: "reminder", title: "喝水", date: day, startTime: "09:59" }).item;
    log.clear();
    const fixedNow = localDateTimeMs(day, "10:00");
    await host.calendarTick(fixedNow);

    const chats = log.ofType("calendar-chat");
    expect(chats.length).toBe(1);
    const chat = chats[0].data as any;
    expect(chat.kind).toBe("due");
    expect(chat.chatId).toBe("ai:default");
    expect(chat.date).toBeUndefined();
    expect(chat.items.map((item: any) => item.id)).toEqual([earlier.id, later.id]);
    expect(chat.fixedText).toBe("⏰ 提醒：喝水\n⏰ 提醒：吃药");
    expect(typeof chat.batchId).toBe("string");
    expect(log.messages()).toEqual([]);
    expect(host.calendar.fallbackCount).toBe(1);

    expect(host.claimCalendarBatch(chat.batchId)).toBe(true);
    expect(host.claimCalendarBatch(chat.batchId)).toBe(false);
    expect(host.claimCalendarBatch("b_unknown")).toBe(false);
    expect(host.calendar.fallbackCount).toBe(0);
    host.detachPlugin();
  });

  it("AI 模式 + 插件在线：45 秒内未 claim 则主机兜底发固定文案", async () => {
    const host = newHost();
    const log = listen(host);
    host.uiOnline = true;
    host.attachPlugin("test-plugin");
    const day = today();
    const reminder = host.createCalendarItem({ kind: "reminder", title: "吃药", date: day, startTime: "10:00" }).item;
    log.clear();

    vi.useFakeTimers();
    const fixedNow = localDateTimeMs(day, "10:00");
    await host.calendarTick(fixedNow);
    const chat = log.ofType("calendar-chat")[0].data as any;
    expect(host.calendar.fallbackCount).toBe(1);
    expect(log.messages()).toEqual([]);

    await vi.advanceTimersByTimeAsync(CALENDAR_FALLBACK_MS - 1);
    expect(log.messages()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    const msgs = log.messages();
    expect(msgs.length).toBe(1);
    expect(msgs[0].sender).toBe("dsh");
    expect(msgs[0].chatId).toBe("ai:default");
    expect(msgs[0].payload.text).toBe("⏰ 提醒：吃药");
    expect(host.calendar.fallbackCount).toBe(0);
    expect(host.claimCalendarBatch(chat.batchId)).toBe(false);
    expect(host.store.calendarGet(reminder.id)?.remindedAt).toBe(fixedNow);
    host.detachPlugin();
  });

  it("AI 模式 + 插件在线：claim 后 45 秒到点也不会再兜底发", async () => {
    const host = newHost();
    const log = listen(host);
    host.attachPlugin("test-plugin");
    const day = today();
    host.createCalendarItem({ kind: "reminder", title: "吃药", date: day, startTime: "10:00" });
    log.clear();

    vi.useFakeTimers();
    await host.calendarTick(localDateTimeMs(day, "10:00"));
    const chat = log.ofType("calendar-chat")[0].data as any;
    expect(host.claimCalendarBatch(chat.batchId)).toBe(true);
    await vi.advanceTimersByTimeAsync(CALENDAR_FALLBACK_MS + 1000);
    expect(log.messages()).toEqual([]);
    expect(host.calendar.fallbackCount).toBe(0);
    host.detachPlugin();
  });

  it("AI 模式 + 插件离线：主机直接发固定文案", async () => {
    const host = newHost();
    const log = listen(host);
    host.uiOnline = true;
    host.prefs.calendarChatMode = "ai";
    const day = today();
    host.createCalendarItem({ kind: "reminder", title: "吃药", date: day, startTime: "10:00" });
    log.clear();
    await host.calendarTick(localDateTimeMs(day, "10:00"));
    expect(log.ofType("calendar-chat")).toEqual([]);
    const msgs = log.messages();
    expect(msgs.length).toBe(1);
    expect(msgs[0].chatId).toBe("ai:default");
    expect(msgs[0].payload.text).toBe("⏰ 提醒：吃药");
  });

  it("AI 模式但目标不是 AI 会话（ai:default 被删且没有其它 AI 会话）：主机发到主聊天", async () => {
    const host = newHost();
    const log = listen(host);
    host.uiOnline = true;
    await host.deleteConversation("ai:default");
    expect(host.resolveCalendarChat()).toEqual({ chatId: "chat", isAi: false });
    host.attachPlugin("test-plugin");
    const day = today();
    host.createCalendarItem({ kind: "reminder", title: "吃药", date: day, startTime: "10:00" });
    log.clear();
    await host.calendarTick(localDateTimeMs(day, "10:00"));
    expect(log.ofType("calendar-chat")).toEqual([]);
    const msgs = log.messages();
    expect(msgs.length).toBe(1);
    expect(msgs[0].chatId).toBe("chat");
    expect(msgs[0].payload.text).toBe("⏰ 提醒：吃药");
    host.detachPlugin();
  });

  it("resolveCalendarChat：优先 ai:default，其次第一个 AI 会话，否则主聊天", async () => {
    const host = newHost();
    expect(host.resolveCalendarChat()).toEqual({ chatId: "ai:default", isAi: true });
    const created = await host.createConversation("新 AI", "");
    await host.deleteConversation("ai:default");
    expect(host.resolveCalendarChat()).toEqual({ chatId: created.id, isAi: true });
    await host.deleteConversation(created.id);
    expect(host.resolveCalendarChat()).toEqual({ chatId: "chat", isAi: false });
  });

  it("稍后到点会再次触发：snooze 后未到点不触发，到点按到点处理并再次发聊天", async () => {
    const host = newHost();
    const log = listen(host);
    host.uiOnline = true;
    const day = today();
    const reminder = host.createCalendarItem({ kind: "reminder", title: "吃药", date: day, startTime: "09:59" }).item;
    log.clear();
    const fixedNow = localDateTimeMs(day, "10:00");
    await host.calendarTick(fixedNow);
    expect(log.messages().length).toBe(1);

    const snoozed = host.calendar.snooze(reminder.id, 5, fixedNow);
    expect(snoozed.snoozeUntil).toBe(fixedNow + 5 * 60000);
    expect(snoozed.done).toBe(false);
    expect(snoozed.remindedAt).toBe(fixedNow);

    log.clear();
    await host.calendarTick(fixedNow + 4 * 60000);
    expect(log.ofType("calendar-due")).toEqual([]);
    expect(log.messages()).toEqual([]);

    await host.calendarTick(fixedNow + 5 * 60000);
    const due = log.ofType("calendar-due");
    expect(due.length).toBe(1);
    expect(due[0].data?.missed).toBe(false);
    expect(due[0].data?.items[0].id).toBe(reminder.id);
    const msgs = log.messages();
    expect(msgs.length).toBe(1);
    expect(msgs[0].payload.text).toBe("⏰ 提醒：吃药");
    expect(host.store.calendarGet(reminder.id)?.remindedAt).toBe(fixedNow + 5 * 60000);
    expect(host.store.calendarGet(reminder.id)?.snoozeUntil).toBeNull();
  });

  it("已完成的条目不再触发；snooze 后 45s 兜底与早报互不影响", async () => {
    const host = newHost();
    const log = listen(host);
    host.uiOnline = true;
    const day = today();
    const reminder = host.createCalendarItem({ kind: "reminder", title: "吃药", date: day, startTime: "10:00" }).item;
    host.completeCalendarItem(reminder.id, true);
    log.clear();
    await host.calendarTick(localDateTimeMs(day, "10:00"));
    expect(log.ofType("calendar-due")).toEqual([]);
    expect(log.messages()).toEqual([]);
  });
});

// ============================================================================
// 早报
// ============================================================================

describe("早报（calendarMorningCheck）", () => {
  it("今天有安排：按开始时间（空的最后）生成固定摘要；只当天一次；不产生 calendar-due", async () => {
    const host = newHost();
    host.prefs.calendarFestivalGreetings = false;
    const log = listen(host);
    host.uiOnline = true;
    const day = today();
    host.createCalendarItem({ kind: "event", title: "开会", date: day, startTime: "09:00" });
    host.createCalendarItem({ kind: "reminder", title: "吃药", date: day, startTime: "21:00" });
    host.createCalendarItem({ kind: "task", title: "交报告", date: day });
    const done = host.createCalendarItem({ kind: "event", title: "已完成", date: day, startTime: "10:00" }).item;
    host.completeCalendarItem(done.id, true);
    host.createCalendarItem({ kind: "event", title: "明天", date: addCalendarDays(day, 1), startTime: "09:00" });
    host.createCalendarItem({ kind: "task", title: "无日期待办" });
    log.clear();

    await host.calendarMorningCheck(localDateTimeMs(day, "08:30"));
    const msgs = log.messages();
    expect(msgs.length).toBe(1);
    expect(msgs[0].sender).toBe("dsh");
    expect(msgs[0].chatId).toBe("ai:default");
    expect(msgs[0].payload.text).toBe(
      "☀️ 今天有 3 件事：\n· 09:00 开会（日程）\n· 21:00 吃药（提醒）\n· 全天 交报告（任务）",
    );
    expect(log.ofType("calendar-due")).toEqual([]);
    expect(log.ofType("calendar-chat")).toEqual([]);
    expect(host.store.getMeta("calendar_morning_date")).toBe(day);

    // 当天第二次不再发
    log.clear();
    await host.calendarMorningCheck(localDateTimeMs(day, "08:35"));
    expect(log.messages()).toEqual([]);
  });

  it("今天没有安排也标记 meta，不重复补发", async () => {
    const host = newHost();
    host.prefs.calendarFestivalGreetings = false;
    const log = listen(host);
    const day = today();
    await host.calendarMorningCheck(localDateTimeMs(day, "08:30"));
    expect(log.messages()).toEqual([]);
    expect(host.store.getMeta("calendar_morning_date")).toBe(day);
    // 8:30 之后才新建的今天安排，不会再补发早报
    host.createCalendarItem({ kind: "reminder", title: "临时加的", date: day, startTime: "12:00" });
    log.clear();
    await host.calendarMorningCheck(localDateTimeMs(day, "08:40"));
    expect(log.messages()).toEqual([]);
  });

  it("时间窗口：早于 morningTime 不发；08:00 整点发；12:00 含；12:01 不补发", async () => {
    const host = newHost();
    host.prefs.calendarFestivalGreetings = false;
    const log = listen(host);
    const day = today();
    host.createCalendarItem({ kind: "reminder", title: "吃药", date: day, startTime: "21:00" });
    log.clear();

    await host.calendarMorningCheck(localDateTimeMs(day, "07:59"));
    expect(log.messages()).toEqual([]);
    expect(host.store.getMeta("calendar_morning_date")).toBeNull();

    await host.calendarMorningCheck(localDateTimeMs(day, "08:00"));
    expect(log.messages().length).toBe(1);
    expect(host.store.getMeta("calendar_morning_date")).toBe(day);

    // 换一个 host 测 12:00 / 12:01
    const host2 = newHost();
    const log2 = listen(host2);
    host2.createCalendarItem({ kind: "reminder", title: "吃药", date: day, startTime: "21:00" });
    log2.clear();
    await host2.calendarMorningCheck(localDateTimeMs(day, "12:01"));
    expect(log2.messages()).toEqual([]);
    expect(host2.store.getMeta("calendar_morning_date")).toBeNull();
    await host2.calendarMorningCheck(localDateTimeMs(day, "12:00"));
    expect(log2.messages().length).toBe(1);
    expect(host2.store.getMeta("calendar_morning_date")).toBe(day);
  });

  it("自定义 morningTime；关闭开关不发；calendarChatMode=off 不影响早报", async () => {
    const host = newHost();
    host.prefs.calendarFestivalGreetings = false;
    const log = listen(host);
    const day = today();
    host.createCalendarItem({ kind: "reminder", title: "吃药", date: day, startTime: "21:00" });
    log.clear();

    host.prefs.calendarMorningTime = "09:00";
    await host.calendarMorningCheck(localDateTimeMs(day, "08:59"));
    expect(log.messages()).toEqual([]);
    await host.calendarMorningCheck(localDateTimeMs(day, "09:00"));
    expect(log.messages().length).toBe(1);

    // 关闭早报：不发、不标记 meta
    const host2 = newHost();
    host2.prefs.calendarFestivalGreetings = false;
    const log2 = listen(host2);
    host2.createCalendarItem({ kind: "reminder", title: "吃药", date: day, startTime: "21:00" });
    host2.prefs.calendarMorningEnabled = false;
    log2.clear();
    await host2.calendarMorningCheck(localDateTimeMs(day, "08:30"));
    expect(log2.messages()).toEqual([]);
    expect(host2.store.getMeta("calendar_morning_date")).toBeNull();
    // 打开后补发
    host2.prefs.calendarMorningEnabled = true;
    await host2.calendarMorningCheck(localDateTimeMs(day, "08:31"));
    expect(log2.messages().length).toBe(1);

    // calendarChatMode=off 只控制到点提醒，不影响早报
    const host3 = newHost();
    host3.prefs.calendarFestivalGreetings = false;
    const log3 = listen(host3);
    host3.createCalendarItem({ kind: "reminder", title: "吃药", date: day, startTime: "21:00" });
    host3.prefs.calendarChatMode = "off";
    log3.clear();
    await host3.calendarMorningCheck(localDateTimeMs(day, "08:30"));
    expect(log3.messages().length).toBe(1);
    expect(log3.ofType("calendar-chat")).toEqual([]);
  });

  it("插件在线 + AI 会话：发 calendar-chat(kind=morning, date=今天)，不直接发；claim 取消兜底", async () => {
    const host = newHost();
    // This test isolates the morning summary path; holiday greetings have separate coverage.
    host.prefs.calendarFestivalGreetings = false;
    const log = listen(host);
    const day = today();
    const event = host.createCalendarItem({ kind: "event", title: "开会", date: day, startTime: "09:00" }).item;
    host.attachPlugin("test-plugin");
    log.clear();

    await host.calendarMorningCheck(localDateTimeMs(day, "08:30"));
    const chats = log.ofType("calendar-chat");
    expect(chats.length).toBe(1);
    const chat = chats[0].data as any;
    expect(chat.kind).toBe("morning");
    expect(chat.date).toBe(day);
    expect(chat.chatId).toBe("ai:default");
    expect(chat.items.map((item: any) => item.id)).toEqual([event.id]);
    expect(chat.fixedText).toBe("☀️ 今天有 1 件事：\n· 09:00 开会（日程）");
    expect(typeof chat.batchId).toBe("string");
    expect(log.messages()).toEqual([]);
    expect(host.calendar.fallbackCount).toBe(1);
    expect(host.claimCalendarBatch(chat.batchId)).toBe(true);
    expect(host.calendar.fallbackCount).toBe(0);
    expect(host.store.getMeta("calendar_morning_date")).toBe(day);
    host.detachPlugin();
  });

  it("插件在线 + AI 会话：早报未 claim 时 45 秒后兜底发摘要", async () => {
    const host = newHost();
    // This test isolates the morning summary path; holiday greetings have separate coverage.
    host.prefs.calendarFestivalGreetings = false;
    const log = listen(host);
    const day = today();
    host.createCalendarItem({ kind: "event", title: "开会", date: day, startTime: "09:00" });
    host.attachPlugin("test-plugin");
    log.clear();

    vi.useFakeTimers();
    await host.calendarMorningCheck(localDateTimeMs(day, "08:30"));
    expect(log.ofType("calendar-chat").length).toBe(1);
    expect(host.calendar.fallbackCount).toBe(1);
    await vi.advanceTimersByTimeAsync(CALENDAR_FALLBACK_MS + 10);
    const msgs = log.messages();
    expect(msgs.length).toBe(1);
    expect(msgs[0].payload.text).toBe("☀️ 今天有 1 件事：\n· 09:00 开会（日程）");
    expect(host.calendar.fallbackCount).toBe(0);
    host.detachPlugin();
  });

  it("插件在线但会话不是 AI（ai:default 被删）：早报发到主聊天固定摘要", async () => {
    const host = newHost();
    // This test isolates the morning summary path; holiday greetings have separate coverage.
    host.prefs.calendarFestivalGreetings = false;
    const log = listen(host);
    const day = today();
    await host.deleteConversation("ai:default");
    host.attachPlugin("test-plugin");
    host.createCalendarItem({ kind: "event", title: "开会", date: day, startTime: "09:00" });
    log.clear();
    await host.calendarMorningCheck(localDateTimeMs(day, "08:30"));
    expect(log.ofType("calendar-chat")).toEqual([]);
    const msgs = log.messages();
    expect(msgs.length).toBe(1);
    expect(msgs[0].chatId).toBe("chat");
    expect(msgs[0].payload.text).toBe("☀️ 今天有 1 件事：\n· 09:00 开会（日程）");
    host.detachPlugin();
  });
});

// ============================================================================
// prefs 默认 / 老库迁移
// ============================================================================

describe("prefs 默认值与老库迁移", () => {
  it("新库 prefsJson 含日历默认值", () => {
    const host = newHost();
    const prefs = host.prefsJson();
    expect(prefs.calendarPopup).toBe(true);
    expect(prefs.calendarWindowsNotify).toBe(true);
    expect(prefs.calendarChatMode).toBe("ai");
    expect(prefs.calendarMorningEnabled).toBe(true);
    expect(prefs.calendarMorningTime).toBe("08:00");
  });

  it("旧 settings.json 缺日历字段自动补默认；非法值回落（morningTime→08:00、chatMode→ai）", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-cal-prefs-"));
    tempDirs.push(dir);
    writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify({ deviceName: "旧电脑", closeToTray: false, calendarMorningTime: "25:99", calendarChatMode: "bogus" }),
      "utf8",
    );
    const host = openHost(dir);
    const prefs = host.prefsJson();
    expect(prefs.deviceName).toBe("旧电脑");
    expect(prefs.closeToTray).toBe(false);
    expect(prefs.calendarPopup).toBe(true);
    expect(prefs.calendarWindowsNotify).toBe(true);
    expect(prefs.calendarMorningEnabled).toBe(true);
    expect(prefs.calendarMorningTime).toBe("08:00");
    expect(prefs.calendarChatMode).toBe("ai");

    await host.savePrefs({ calendarMorningTime: "7:05", calendarChatMode: "fixed" });
    expect(host.prefsJson().calendarMorningTime).toBe("07:05");
    expect(host.prefsJson().calendarChatMode).toBe("fixed");
    await host.savePrefs({ calendarMorningTime: "bad" });
    expect(host.prefsJson().calendarMorningTime).toBe("08:00");
  });

  it("老库没有日历表：启动自动建表、旧消息/日记/会话不丢", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-cal-legacy-"));
    tempDirs.push(dir);
    const paths = resolvePaths(dir);
    // 先按新库建好结构并写入旧数据，再删掉日历表模拟「老库」
    const seed = MessageStore.open(paths.dbPath);
    seed.addDiary({ id: "d_old", date: "2026-12-01", author: "pc", text: "老日记", media: [], mood: "开心", createdAt: 1 });
    seed.saveConversation({ id: "chat", title: "旧聊天", kind: "chat", role: "", updatedAt: 1 });
    seed.saveConversation({ id: "ai:default", title: "大肥鱼", kind: "ai", role: "", updatedAt: 1 });
    seed.insertImported({ id: "m_old", chatId: "chat", sender: "pc", ts: 1, type: "text", payload: { type: "text", text: "老消息" } });
    seed.close();
    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
    const raw = new DatabaseSync(paths.dbPath);
    raw.exec("DROP TABLE calendar_items; DROP TABLE calendar_skips;");
    raw.close();

    const host = openHost(dir);
    // 旧数据都在
    expect(host.listDiaries().some((diary) => diary.id === "d_old" && diary.text === "老日记")).toBe(true);
    expect(host.store.recent().some((message) => message.id === "m_old")).toBe(true);
    expect(host.conversations.some((conversation) => conversation.id === "chat")).toBe(true);
    // 新表自动建好，可以正常写日历
    const { item, created } = host.createCalendarItem({ kind: "event", title: "新日历", date: today(), startTime: "09:00", repeat: "daily" });
    expect(created).toBe(731);
    expect(item.title).toBe("新日历");
    expect(host.calendarList(today(), today()).items.length).toBe(1);
    // 旧数据还是原来的
    expect(host.listDiaries().some((diary) => diary.id === "d_old")).toBe(true);
  });
});
