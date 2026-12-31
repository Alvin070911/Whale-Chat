import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { HostService } from "../src/host.js";
import { resolvePaths } from "../src/paths.js";
import { addCalendarDays, localDateAt, localDateTimeMs } from "../src/calendar.js";

process.env.WHALE_NO_BRIDGE = "1";
process.env.WHALE_WS_PORT = "0";
process.env.WHALE_MEDIA_PORT = "0";
process.env.WHALE_API_PORT = "0";

const ITEM_KEYS = [
  "author", "createdAt", "date", "done", "doneAt", "endTime", "id", "kind", "note", "remindAt",
  "remindBefore", "remindedAt", "repeat", "seriesId", "snoozeUntil", "startTime", "title", "updatedAt",
];

let host: HostService;
let dir: string;
let base: string;

/** 测试里创建的所有带提醒条目都放到「明天」之后，避免主机真实 5s 调度器在测试中途抢跑。 */
function today(): string {
  return localDateAt(Date.now());
}

function tomorrow(): string {
  return addCalendarDays(today(), 1);
}

const sseClients: { close: () => void }[] = [];

interface SseClient {
  events: { type: string; data?: any }[];
  waitForEvent(type: string, predicate?: (event: any) => boolean, timeoutMs?: number): Promise<any>;
  close(): void;
}

/** 直接读 /events 或 /plugin/events 的 SSE 文本流（隔离端口，随机端口=0）。 */
async function openSse(route: string): Promise<SseClient> {
  const controller = new AbortController();
  const separator = route.includes("?") ? "&" : "?";
  const response = await fetch(base + route + separator + "token=" + encodeURIComponent(host.apiToken), {
    signal: controller.signal,
    headers: { accept: "text/event-stream" },
  });
  expect(response.ok).toBe(true);
  const events: { type: string; data?: any }[] = [];
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index = buffer.indexOf("\n\n");
        while (index >= 0) {
          const chunk = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          for (const line of chunk.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            try {
              events.push(JSON.parse(line.slice(6)));
            } catch {
              // 忽略坏行
            }
          }
          index = buffer.indexOf("\n\n");
        }
      }
    } catch {
      // abort 导致的中断
    }
  })();
  const client: SseClient = {
    events,
    async waitForEvent(type, predicate = () => true, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = events.find((event) => event.type === type && predicate(event));
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error(
        "等不到 SSE 事件 " + type + "，已收到: " + events.map((event) => event.type).join(",") + "（pump=" + String(pump ? "on" : "off") + "）",
      );
    },
    close() {
      controller.abort();
      void pump;
    },
  };
  sseClients.push(client);
  return client;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("waitUntil 超时");
}

async function call(
  method: string,
  route: string,
  body?: unknown,
  withToken = true,
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (withToken) headers["x-whale-token"] = host.apiToken;
  const response = await fetch(base + route, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "whale-cal-api-"));
  host = new HostService(resolvePaths(dir));
  host.init();
  await host.start();
  base = "http://127.0.0.1:" + host.apiPort;
});

afterEach(async () => {
  for (const client of sseClients.splice(0)) client.close();
  await host.stop();
  host.dispose();
  rmSync(dir, { recursive: true, force: true });
});

describe("REST /calendar", () => {
  it("所有日历数据接口都必须带 x-whale-token", async () => {
    const denied = await call("POST", "/calendar", { kind: "event", title: "x", date: today() }, false);
    expect(denied.status).toBe(401);
    expect(denied.body.error).toContain("x-whale-token");

    const deniedDelete = await fetch(base + "/calendar?id=x", { method: "DELETE" });
    expect(deniedDelete.status).toBe(401);
    const deniedClaim = await fetch(base + "/calendar/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ batchId: "x" }),
    });
    expect(deniedClaim.status).toBe(401);

    const deniedList = await call("GET", "/calendar", undefined, false);
    expect(deniedList.status).toBe(401);

    const list = await call("GET", "/calendar");
    expect(list.status).toBe(200);
    expect(Object.keys(list.body).sort()).toEqual(["days", "items", "undated"]);
    expect(Array.isArray(list.body.days)).toBe(true);
    expect(list.body.items).toEqual([]);
    expect(list.body.undated).toEqual([]);
  });

  it("POST 新建 event：返回 {ok,item,created}；GET 拉回同一行；所有字段显式输出", async () => {
    const day = tomorrow();
    const created = await call("POST", "/calendar", {
      kind: "event", title: " 开会 ", date: day, startTime: "14:00", endTime: "15:00", author: "dsh",
    });
    expect(created.status).toBe(200);
    expect(Object.keys(created.body).sort()).toEqual(["created", "item", "ok"]);
    expect(created.body.ok).toBe(true);
    expect(created.body.created).toBe(1);
    expect(created.body.item.title).toBe("开会");
    expect(created.body.item.startTime).toBe("14:00");
    expect(created.body.item.endTime).toBe("15:00");
    expect(created.body.item.remindBefore).toBe(10);
    expect(created.body.item.remindAt).toBe(localDateTimeMs(day, "13:50"));
    expect(created.body.item.author).toBe("dsh");
    expect(Object.keys(created.body.item).sort()).toEqual(ITEM_KEYS);
    expect(created.body.items).toBeUndefined();

    const list = await call("GET", "/calendar?from=" + day + "&to=" + day);
    expect(list.status).toBe(200);
    expect(list.body.items.length).toBe(1);
    expect(list.body.items[0].id).toBe(created.body.item.id);
    expect(list.body.items[0].seriesId).toBeNull();
    expect(list.body.undated).toEqual([]);
  });

  it("重复系列：POST 响应瘦身（只回首条 + created 计数），GET 区间拉回 occurrences", async () => {
    const start = tomorrow();
    const created = await call("POST", "/calendar", {
      kind: "event", title: "站会", date: start, startTime: "09:00", repeat: "daily",
    });
    expect(created.status).toBe(200);
    expect(created.body.created).toBe(731);
    expect(created.body.item.seriesId).toMatch(/^s_/);
    expect(created.body.item.repeat).toBe("daily");
    expect(created.body.items).toBeUndefined();
    expect(created.body.occurrences).toBeUndefined();

    const list = await call("GET", "/calendar?from=" + start + "&to=" + addCalendarDays(start, 6));
    expect(list.body.items.length).toBe(7);
    expect(list.body.items.map((item: any) => item.date)).toEqual(
      Array.from({ length: 7 }, (_, index) => addCalendarDays(start, index)),
    );
    expect(list.body.items.every((item: any) => item.seriesId === created.body.item.seriesId)).toBe(true);
    expect(list.body.items[0].id).toBe(created.body.item.id);
  });

  it("POST 校验失败返回 400 {error}；坏 JSON/非对象 400", async () => {
    const day = tomorrow();
    const cases: [Record<string, unknown>, string][] = [
      [{ kind: "event", title: " ", date: day }, "标题"],
      [{ kind: "event", date: day }, "标题"],
      [{ kind: "meeting", title: "开会", date: day }, "类型"],
      [{ kind: "event", title: "开会", date: "2026-02-30" }, "日期"],
      [{ kind: "event", title: "开会", date: day, startTime: "25:00" }, "时间"],
      [{ kind: "event", title: "开会", date: day, startTime: "14:00", endTime: "13:00" }, "结束时间"],
      [{ kind: "reminder", title: "吃药", date: day }, "时间"],
      [{ kind: "event", title: "开会", date: day, remindBefore: 7 }, "提前"],
    ];
    for (const [body, part] of cases) {
      const res = await call("POST", "/calendar", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(String(res.body.error)).toContain(part);
    }

    const badJson = await fetch(base + "/calendar", {
      method: "POST",
      headers: { "content-type": "application/json", "x-whale-token": host.apiToken },
      body: "{oops",
    });
    expect(badJson.status).toBe(400);
    expect((await badJson.json() as any).error).toBeTruthy();

    const arrayBody = await fetch(base + "/calendar", {
      method: "POST",
      headers: { "content-type": "application/json", "x-whale-token": host.apiToken },
      body: "[]",
    });
    expect(arrayBody.status).toBe(400);

    // 没有写入任何脏数据
    const list = await call("GET", "/calendar?from=" + day + "&to=" + day);
    expect(list.body.items).toEqual([]);
  });

  it("GET：默认范围今天-30..今天+90；from/to 越界校验；undated 单独返回；只传 from 会自动补 to", async () => {
    const day = today();
    const near = addCalendarDays(day, 1);
    const far = addCalendarDays(day, 200);
    const nearItem = (await call("POST", "/calendar", { kind: "event", title: "近的", date: near, startTime: "14:00" })).body.item;
    const farItem = (await call("POST", "/calendar", { kind: "event", title: "远的", date: far, startTime: "14:00" })).body.item;
    const undated = (await call("POST", "/calendar", { kind: "task", title: "买牛奶" })).body.item;

    const defaults = await call("GET", "/calendar");
    expect(defaults.status).toBe(200);
    const ids = defaults.body.items.map((item: any) => item.id);
    expect(ids).toContain(nearItem.id);
    expect(ids).not.toContain(farItem.id);
    expect(defaults.body.undated.map((item: any) => item.id)).toContain(undated.id);
    expect(defaults.body.undated.find((item: any) => item.id === undated.id).date).toBeNull();

    const ranged = await call("GET", "/calendar?from=" + far + "&to=" + far);
    expect(ranged.body.items.map((item: any) => item.id)).toEqual([farItem.id]);
    // undated 不受范围影响
    expect(ranged.body.undated.map((item: any) => item.id)).toContain(undated.id);

    // 只传 from（远到超过默认 to）→ 自动补 from+90，而不是报错
    const onlyFrom = await call("GET", "/calendar?from=" + far);
    expect(onlyFrom.status).toBe(200);
    expect(onlyFrom.body.items.map((item: any) => item.id)).toContain(farItem.id);

    expect((await call("GET", "/calendar?from=2026-02-30&to=" + day)).status).toBe(400);
    expect((await call("GET", "/calendar?from=" + addCalendarDays(day, 5) + "&to=" + day)).status).toBe(400);
    expect((await call("GET", "/calendar?from=" + day + "&to=2026-13-01")).status).toBe(400);
  });

  it("PATCH：single / future 返回 {ok,item,updated}；400/404", async () => {
    const start = tomorrow();
    const created = await call("POST", "/calendar", {
      kind: "event", title: "站会", date: start, startTime: "09:00", repeat: "daily",
    });
    const seriesId = created.body.item.seriesId;
    const rows = (await call("GET", "/calendar?from=" + start + "&to=" + addCalendarDays(start, 2))).body.items;

    const single = await call("PATCH", "/calendar", { id: rows[1].id, title: "只改一次" });
    expect(single.status).toBe(200);
    expect(Object.keys(single.body).sort()).toEqual(["item", "ok", "updated"]);
    expect(single.body.updated).toBe(1);
    expect(single.body.item.id).toBe(rows[1].id);
    expect(single.body.item.title).toBe("只改一次");
    expect(single.body.items).toBeUndefined();

    const future = await call("PATCH", "/calendar", {
      id: rows[2].id, scope: "future", title: "从这次起", startTime: "10:00",
    });
    expect(future.status).toBe(200);
    expect(future.body.ok).toBe(true);
    expect(future.body.item.title).toBe("从这次起");
    expect(future.body.item.startTime).toBe("10:00");
    // date >= start+2 的行：start+2 .. start+730 共 729 行
    expect(future.body.updated).toBe(729);
    expect(future.body.items).toBeUndefined();

    const check = await call("GET", "/calendar?from=" + start + "&to=" + addCalendarDays(start, 3));
    expect(check.body.items.map((item: any) => item.title)).toEqual(["站会", "只改一次", "从这次起", "从这次起"]);
    expect(check.body.items.every((item: any) => item.seriesId === seriesId)).toBe(true);

    const badRepeat = await call("PATCH", "/calendar", { id: rows[1].id, repeat: "weekly" });
    expect(badRepeat.status).toBe(400);
    expect(badRepeat.body.error).toContain("从这一次起");
    expect((await call("PATCH", "/calendar", { id: "c_nope", title: "x" })).status).toBe(404);
    expect((await call("PATCH", "/calendar", { title: "x" })).status).toBe(400);
    expect((await call("PATCH", "/calendar", { id: rows[0].id, scope: "all" })).status).toBe(400);
  });

  it("complete / 取消完成：{ok,item}；404；done 校验 400", async () => {
    const reminder = (await call("POST", "/calendar", {
      kind: "reminder", title: "吃药", date: tomorrow(), startTime: "21:00",
    })).body.item;
    const done = await call("POST", "/calendar/complete", { id: reminder.id });
    expect(done.status).toBe(200);
    expect(done.body.ok).toBe(true);
    expect(done.body.item.done).toBe(true);
    expect(done.body.item.doneAt).toBeGreaterThan(0);
    expect(done.body.item.remindedAt).toBeNull();

    const undone = await call("POST", "/calendar/complete", { id: reminder.id, done: false });
    expect(undone.status).toBe(200);
    expect(undone.body.item.done).toBe(false);
    expect(undone.body.item.doneAt).toBeNull();

    expect((await call("POST", "/calendar/complete", { id: "c_nope" })).status).toBe(404);
    expect((await call("POST", "/calendar/complete", {})).status).toBe(400);
    expect((await call("POST", "/calendar/complete", { id: reminder.id, done: "yes" })).status).toBe(400);
  });

  it("snooze：{ok,item}；未到点取 max(remindAt, now+minutes)；无提醒/非法分钟/404 报错", async () => {
    const reminder = (await call("POST", "/calendar", {
      kind: "reminder", title: "吃药", date: tomorrow(), startTime: "09:00",
    })).body.item;
    const snoozed = await call("POST", "/calendar/snooze", { id: reminder.id, minutes: 10 });
    expect(snoozed.status).toBe(200);
    expect(snoozed.body.ok).toBe(true);
    expect(snoozed.body.item.id).toBe(reminder.id);
    expect(snoozed.body.item.snoozeUntil).toBe(reminder.remindAt);
    expect(snoozed.body.item.remindedAt).toBeGreaterThan(0);
    expect(snoozed.body.item.done).toBe(false);

    const silent = (await call("POST", "/calendar", {
      kind: "event", title: "不提醒", date: tomorrow(), startTime: "09:00", remindBefore: -1,
    })).body.item;
    const silentSnooze = await call("POST", "/calendar/snooze", { id: silent.id, minutes: 5 });
    expect(silentSnooze.status).toBe(400);
    expect(silentSnooze.body.error).toContain("没有设置提醒");

    for (const minutes of [0, 121, "abc", null, true]) {
      const bad = await call("POST", "/calendar/snooze", { id: reminder.id, minutes });
      expect(bad.status, String(minutes)).toBe(400);
    }
    expect((await call("POST", "/calendar/snooze", { id: "c_nope", minutes: 5 })).status).toBe(404);
    expect((await call("POST", "/calendar/snooze", { minutes: 5 })).status).toBe(400);
  });

  it("DELETE：single / future 返回 {ok,removed}；404；缺 id / 坏 scope 400", async () => {
    const start = tomorrow();
    await call("POST", "/calendar", { kind: "event", title: "站会", date: start, startTime: "09:00", repeat: "daily" });
    const rows = (await call("GET", "/calendar?from=" + start + "&to=" + addCalendarDays(start, 3))).body.items;

    // 单次删 start+1
    const single = await call("DELETE", "/calendar?id=" + rows[1].id + "&scope=single");
    expect(single.status).toBe(200);
    expect(single.body).toEqual({ ok: true, removed: 1 });

    // future 删 start+2 及之后：start+2 .. start+730 共 729 行
    const future = await call("DELETE", "/calendar?id=" + rows[2].id + "&scope=future");
    expect(future.status).toBe(200);
    expect(future.body).toEqual({ ok: true, removed: 729 });

    const left = await call("GET", "/calendar?from=" + start + "&to=" + addCalendarDays(start, 5));
    expect(left.body.items.map((item: any) => item.date)).toEqual([start]); // start+1 单删、start+2 起全删
    expect(left.body.items[0].seriesId).toBeNull();

    expect((await call("DELETE", "/calendar?id=c_nope")).status).toBe(404);
    expect((await call("DELETE", "/calendar")).status).toBe(400);
    expect((await call("DELETE", "/calendar?id=" + rows[0].id + "&scope=all")).status).toBe(400);
  });

  it("GET /diaries 支持 from/to 区间；保留 date/limit 旧行为；非法日期 400", async () => {
    const day = today();
    const post = async (date: string, text: string) => {
      const res = await call("POST", "/diaries", { date, author: "pc", text });
      expect(res.status).toBe(200);
    };
    await post(addCalendarDays(day, -2), "前天");
    await post(day, "今天");
    await post(addCalendarDays(day, 2), "后天");
    await post(addCalendarDays(day, 10), "十天后");

    const range = await call("GET", "/diaries?from=" + addCalendarDays(day, -3) + "&to=" + addCalendarDays(day, 3));
    expect(range.status).toBe(200);
    expect(Object.keys(range.body)).toEqual(["diaries"]);
    expect(range.body.diaries.map((diary: any) => diary.text)).toEqual(["前天", "今天", "后天"]);

    const byDate = await call("GET", "/diaries?date=" + day);
    expect(byDate.body.diaries.map((diary: any) => diary.text)).toEqual(["今天"]);

    const limited = await call("GET", "/diaries?limit=2");
    expect(limited.body.diaries.length).toBe(2);
    expect(limited.body.diaries[0].date).toBe(addCalendarDays(day, 10));

    // 只传 from：to 缺省今天+90，能覆盖到十天后
    const onlyFrom = await call("GET", "/diaries?from=" + day);
    expect(onlyFrom.body.diaries.map((diary: any) => diary.text)).toEqual(["今天", "后天", "十天后"]);

    expect((await call("GET", "/diaries?from=2026-02-30")).status).toBe(400);
    expect((await call("GET", "/diaries?from=" + addCalendarDays(day, 5) + "&to=" + day)).status).toBe(400);
  });

  it("GET/PUT /prefs：日历新键默认值可读写；非法值回落", async () => {
    const before = await call("GET", "/prefs");
    expect(before.status).toBe(200);
    expect(before.body.prefs.calendarPopup).toBe(true);
    expect(before.body.prefs.calendarWindowsNotify).toBe(true);
    expect(before.body.prefs.calendarChatMode).toBe("ai");
    expect(before.body.prefs.calendarMorningEnabled).toBe(true);
    expect(before.body.prefs.calendarMorningTime).toBe("08:00");

    const saved = await call("PUT", "/prefs", {
      calendarPopup: false,
      calendarWindowsNotify: false,
      calendarChatMode: "fixed",
      calendarMorningEnabled: false,
      calendarMorningTime: "09:30",
      deviceName: "测试电脑",
    });
    expect(saved.status).toBe(200);
    expect(saved.body.prefs.calendarPopup).toBe(false);
    expect(saved.body.prefs.calendarWindowsNotify).toBe(false);
    expect(saved.body.prefs.calendarChatMode).toBe("fixed");
    expect(saved.body.prefs.calendarMorningEnabled).toBe(false);
    expect(saved.body.prefs.calendarMorningTime).toBe("09:30");
    expect(saved.body.prefs.deviceName).toBe("测试电脑");
    // 原有默认值没被弄丢
    expect(saved.body.prefs.closeToTray).toBe(true);

    const after = await call("GET", "/prefs");
    expect(after.body.prefs.calendarChatMode).toBe("fixed");
    expect(after.body.prefs.calendarMorningTime).toBe("09:30");

    const bad = await call("PUT", "/prefs", { calendarMorningTime: "99:99", calendarChatMode: "weird" });
    expect(bad.status).toBe(200);
    expect(bad.body.prefs.calendarMorningTime).toBe("08:00");
    expect(bad.body.prefs.calendarChatMode).toBe("ai");
  });
});

describe("SSE 日历事件", () => {
  it("/events 连接/断开联动 uiOnline；新建/编辑/完成/稍后/删除都发 calendar 事件（带 reason）", async () => {
    expect(host.uiOnline).toBe(false);
    const ui = await openSse("/events");
    await waitUntil(() => host.uiOnline);
    expect(host.health().uiOnline).toBe(true);

    const created = await call("POST", "/calendar", {
      kind: "reminder", title: "吃药", date: tomorrow(), startTime: "09:00",
    });
    const id = created.body.item.id;
    const createEvent = await ui.waitForEvent("calendar", (event) => event.data?.reason === "create");
    expect(createEvent.data.id).toBe(id);

    await call("PATCH", "/calendar", { id, title: "吃药2" });
    const updateEvent = await ui.waitForEvent("calendar", (event) => event.data?.reason === "update" && event.data?.id === id);
    expect(updateEvent.data.reason).toBe("update");

    await call("POST", "/calendar/snooze", { id, minutes: 5 });
    await ui.waitForEvent("calendar", (event) => event.data?.reason === "snooze" && event.data?.id === id);

    await call("POST", "/calendar/complete", { id });
    await ui.waitForEvent("calendar", (event) => event.data?.reason === "complete" && event.data?.id === id);

    await call("DELETE", "/calendar?id=" + id);
    await ui.waitForEvent("calendar", (event) => event.data?.reason === "delete" && event.data?.id === id);

    ui.close();
    await waitUntil(() => !host.uiOnline);
    expect(host.health().uiOnline).toBe(false);

    // 插件流不参与 uiOnline
    const plugin = await openSse("/plugin/events");
    await waitUntil(() => host.pluginOnline);
    expect(host.uiOnline).toBe(false);
    plugin.close();
    await waitUntil(() => !host.pluginOnline);
    expect(host.uiOnline).toBe(false);
  });

  it("calendar-due：UI 在线直接收到；UI 离线进队列，重连后补发", async () => {
    const start = tomorrow();
    const fixedNow = localDateTimeMs(start, "10:00");

    const ui = await openSse("/events");
    await waitUntil(() => host.uiOnline);
    const online = (await call("POST", "/calendar", {
      kind: "reminder", title: "在线到点", date: start, startTime: "10:00",
    })).body.item;
    await host.calendarTick(fixedNow);
    const due1 = await ui.waitForEvent("calendar-due", (event) => event.data?.items?.some((item: any) => item.id === online.id));
    expect(due1.data.missed).toBe(false);
    expect(due1.data.at).toBe(fixedNow);
    expect(due1.data.items[0].remindedAt).toBe(fixedNow);
    expect(due1.data.items[0].snoozeUntil).toBeNull();
    expect(typeof due1.data.batchId).toBe("string");
    // 到点聊天：默认 AI 模式但插件离线 → 主机直接发固定文案（经 /events 也能看到 message 事件）
    await ui.waitForEvent("message", (event) => event.data?.payload?.text === "⏰ 提醒：在线到点");

    // UI 断开 → 离线
    ui.close();
    await waitUntil(() => !host.uiOnline);

    const offline = (await call("POST", "/calendar", {
      kind: "reminder", title: "离线到点", date: start, startTime: "10:01",
    })).body.item;
    await host.calendarTick(localDateTimeMs(start, "10:01"));
    expect(host.calendar.pendingUiBatches.length).toBe(1);
    expect(host.calendar.pendingUiBatches[0].items[0].id).toBe(offline.id);

    // 重连 → setUiOnline(true) 刷出 pending
    const ui2 = await openSse("/events");
    const due2 = await ui2.waitForEvent("calendar-due", (event) => event.data?.items?.some((item: any) => item.id === offline.id));
    expect(due2.data.missed).toBe(false);
    expect(host.calendar.pendingUiBatches).toEqual([]);
    ui2.close();
    await waitUntil(() => !host.uiOnline);
  });

  it("calendar-chat 只转发给插件流；UI 只收到 calendar / calendar-due；claim 取消兜底；missed 不发聊天", async () => {
    const start = tomorrow();
    const fixedNow = localDateTimeMs(start, "10:00");
    const ui = await openSse("/events");
    const plugin = await openSse("/plugin/events");
    await waitUntil(() => host.uiOnline && host.pluginOnline);

    const onTime = (await call("POST", "/calendar", {
      kind: "reminder", title: "AI 到点", date: start, startTime: "10:00",
    })).body.item;
    await host.calendarTick(fixedNow);

    const chat = await plugin.waitForEvent("calendar-chat", (event) => event.data?.items?.some((item: any) => item.id === onTime.id));
    expect(chat.data.kind).toBe("due");
    expect(chat.data.chatId).toBe("ai:default");
    expect(chat.data.fixedText).toBe("⏰ 提醒：AI 到点");
    expect(chat.data.date).toBeUndefined();
    expect(chat.data.items).toHaveLength(1);
    expect(chat.data.items[0].remindedAt).toBe(fixedNow);
    expect(typeof chat.data.batchId).toBe("string");

    // UI 收到 calendar(reason=due) 与 calendar-due，但收不到 calendar-chat
    await ui.waitForEvent("calendar", (event) => event.data?.reason === "due");
    await ui.waitForEvent("calendar-due", (event) => event.data?.items?.some((item: any) => item.id === onTime.id));
    await new Promise((resolve) => setTimeout(resolve, 80));
    // 契约：UI 继续收全部事件（calendar-chat 由 UI 自己忽略）；通知类只出现在 UI 流
    expect(ui.events.some((event) => event.type === "calendar-due")).toBe(true);
    // 插件流收不到 calendar-due；主机没有直接发消息
    expect(plugin.events.some((event) => event.type === "calendar-due")).toBe(false);
    expect(ui.events.some((event) => event.type === "message")).toBe(false);

    // claim 成功取消兜底；重复 claim 返回 false
    const claimed = await call("POST", "/calendar/claim", { batchId: chat.data.batchId });
    expect(claimed.status).toBe(200);
    expect(claimed.body).toEqual({ ok: true, claimed: true });
    expect((await call("POST", "/calendar/claim", { batchId: chat.data.batchId })).body).toEqual({ ok: true, claimed: false });
    expect(host.calendar.fallbackCount).toBe(0);
    expect((await call("POST", "/calendar/claim", {})).status).toBe(400);

    // 错过项：只进 UI missed 批次，插件收不到新的 calendar-chat
    const missed = (await call("POST", "/calendar", {
      kind: "reminder", title: "错过项", date: start, startTime: "09:50",
    })).body.item;
    await host.calendarTick(localDateTimeMs(start, "10:00"));
    const missedBatch = await ui.waitForEvent("calendar-due", (event) => event.data?.missed === true && event.data?.items?.some((item: any) => item.id === missed.id));
    expect(missedBatch.data.items).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(plugin.events.filter((event) => event.type === "calendar-chat")).toHaveLength(1);
    expect(ui.events.some((event) => event.type === "message")).toBe(false);

    ui.close();
    plugin.close();
    await waitUntil(() => !host.uiOnline && !host.pluginOnline);
  });
});
