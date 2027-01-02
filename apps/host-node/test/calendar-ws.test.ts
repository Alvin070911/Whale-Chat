import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";

import {
  SecureChannel,
  WhaleIdentity,
  WireFrame,
  b64,
  createClientHelloProof,
  deriveSessionSecret,
  unwrapSessionSecret,
  frameFromJson,
  frameToJson,
  fromB64,
  parsePairing,
} from "@whale/protocol";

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

function today(): string {
  return localDateAt(Date.now());
}

/** 每个用例用互不重叠的未来日期段，避免主机真实调度器/其它用例互相干扰。 */
function dateAt(daysFromToday: number): string {
  return addCalendarDays(today(), daysFromToday);
}

/** 模拟 Android 端的最小安全 WS 客户端（与 Flutter/Kotlin 走同一套字节协议）。 */
class TestClient {
  identity = WhaleIdentity.generate();
  channel: SecureChannel | null = null;
  master: Buffer | null = null;
  received: WireFrame[] = [];
  private pendingClientNonce: Buffer | null = null;

  private constructor(private readonly socket: WebSocket) {}

  static async connect(port: number): Promise<TestClient> {
    const socket = new WebSocket("wss://127.0.0.1:" + port, { rejectUnauthorized: false, servername: "whalechat.local" });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    const client = new TestClient(socket);
    socket.on("message", (data: Buffer) => void client.onData(data.toString()));
    return client;
  }

  private async onData(raw: string): Promise<void> {
    const json = JSON.parse(raw) as Record<string, unknown>;
    if ("e" in json && "c" in json) {
      if (!this.channel) return;
      this.received.push(frameFromJson(this.channel.open(json)));
      return;
    }
    if (json["type"] === "session.init") {
      const body = json["body"] as Record<string, string>;
      const nonce = this.pendingClientNonce;
      if (!this.master || !nonce || body.clientNonce !== b64(nonce)) return;
      const sessionKey = unwrapSessionSecret(this.master, nonce, {
        nonce: body.nonce, ciphertext: body.ciphertext, tag: body.tag,
      });
      this.channel = SecureChannel.forClient(sessionKey);
      this.pendingClientNonce = null;
      return;
    }
    const frame = frameFromJson(json);
    if (frame.type === "pair.ok") {
      const nonce = this.pendingClientNonce;
      if (!nonce || frame.clientNonce !== b64(nonce)) throw new Error("pair handshake nonce mismatch");
      this.master = deriveSessionSecret(this.identity, fromB64(frame.serverPublicKey));
      const sessionKey = unwrapSessionSecret(this.master, nonce, {
        nonce: frame.nonce, ciphertext: frame.ciphertext, tag: frame.tag,
      });
      this.channel = SecureChannel.forClient(sessionKey);
      this.pendingClientNonce = null;
    }
    this.received.push(frame);
  }

  sendPlain(frame: WireFrame): void {
    if (frame.type === "hello" || frame.type === "pair.request") {
      const nonce = randomBytes(32);
      this.pendingClientNonce = nonce;
      this.channel = null;
      const withNonce = frame.type === "hello"
        ? {
            ...frame,
            clientNonce: b64(nonce),
            proof: b64(this.master ? createClientHelloProof(this.master, frame.deviceId, nonce) : randomBytes(32)),
          } as WireFrame
        : { ...frame, clientNonce: b64(nonce) } as WireFrame;
      this.socket.send(JSON.stringify(frameToJson(withNonce)));
      return;
    }
    this.socket.send(JSON.stringify(frameToJson(frame)));
  }

  send(frame: WireFrame): void {
    if (!this.channel) {
      this.sendPlain(frame);
      return;
    }
    this.socket.send(JSON.stringify(this.channel.seal(frameToJson(frame))));
  }

  async pair(code: string, name = "测试手机"): Promise<void> {
    const payload = parsePairing(code);
    this.sendPlain({
      type: "pair.request",
      token: payload.token,
      deviceName: name,
      devicePublicKey: this.identity.publicKeyBase64,
    });
    const welcome = await this.waitFor("welcome");
    if (welcome.type === "welcome" && welcome.fullSyncRequired) {
      const snapshot = await this.waitFor("deletion.snapshot");
      if (snapshot.type !== "deletion.snapshot") throw new Error("initial deletion snapshot missing");
      this.send({
        type: "deletion.snapshot.ack",
        snapshotId: snapshot.snapshotId,
        generation: snapshot.generation,
        through: snapshot.through,
      });
      this.send({ type: "ping" });
      await this.waitFor("pong");
      this.send({ type: "sync.req", after: 0, limit: 500 });
      const sync = await this.waitFor("sync.res");
      if (sync.type !== "sync.res") throw new Error("initial history sync missing");
      this.send({ type: "sync.complete", generation: snapshot.generation, cursor: welcome.cursor });
      const ack = await this.waitFor("sync.complete.ack");
      if (ack.type !== "sync.complete.ack") throw new Error("initial full sync ACK missing");
    }
  }

  async waitFor(type: string, timeoutMs = 4000): Promise<WireFrame> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.received.find((frame) => frame.type === type);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("等不到帧: " + type + "，收到 " + this.received.map((f: any) => f.type).join(","));
  }

  private calendarFrames(op: string): { op: string; payload: any }[] {
    return this.received
      .filter((frame): frame is Extract<WireFrame, { type: "calendar" }> => frame.type === "calendar")
      .filter((frame) => frame.op === op)
      .map((frame) => ({ op: frame.op, payload: frame.payload as any }));
  }

  /** 等一帧 calendar 帧；op 用短名（state/refresh/saved/error）。 */
  async waitForCalendar(
    op: string,
    predicate: (payload: any) => boolean = () => true,
    timeoutMs = 4000,
  ): Promise<{ op: string; payload: any }> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.calendarFrames(op).find((frame) => predicate(frame.payload));
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(
      "等不到 calendar 帧 op=" + op + "，已收到 " +
        this.received.map((f: any) => f.type + (f.op ? ":" + f.op : "")).join(","),
    );
  }

  calendarFramesOf(op: string): { op: string; payload: any }[] {
    return this.calendarFrames(op);
  }

  close(): void {
    this.socket.close();
  }
}

describe("Android WS calendar 帧", () => {
  let host: HostService;
  let dir: string;
  let base: string;
  const clients: TestClient[] = [];

  const pairNew = async (name = "测试手机"): Promise<TestClient> => {
    host.beginPairing();
    const client = await TestClient.connect(host.wsPort);
    clients.push(client);
    await client.pair(host.pairingCode!, name);
    return client;
  };

  const call = async (method: string, route: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const response = await fetch(base + route, {
      method,
      headers: { "content-type": "application/json", "x-whale-token": host.apiToken },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  beforeEach(async () => {
    // 每个用例一台干净主机：重复系列会跨很多天，共享库会互相污染 GET 范围
    dir = mkdtempSync(path.join(tmpdir(), "whale-cal-ws-"));
    host = new HostService(resolvePaths(dir));
    host.init();
    await host.start();
    base = "http://127.0.0.1:" + host.apiPort;
  });

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      try {
        client.close();
      } catch {
        // 已断开
      }
    }
    await host.stop();
    host.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  it("calendar.get：只向请求方回 state（items / undated / diaries，范围与字段按契约）", async () => {
    const start = dateAt(1);
    const end = dateAt(2);
    const event = (await call("POST", "/calendar", { kind: "event", title: "开会", date: start, startTime: "14:00" })).body.item;
    const reminder = (await call("POST", "/calendar", { kind: "reminder", title: "吃药", date: end, startTime: "21:00" })).body.item;
    const undated = (await call("POST", "/calendar", { kind: "task", title: "买牛奶" })).body.item;
    await call("POST", "/diaries", { date: dateAt(0), author: "pc", text: "前一天" });
    await call("POST", "/diaries", { date: start, author: "dsh", text: "当天" });
    await call("POST", "/diaries", { date: dateAt(2), author: "pc", text: "后一天" });
    await call("POST", "/diaries", { date: dateAt(12), author: "pc", text: "范围外" });

    const a = await pairNew("手机 A");
    const b = await pairNew("手机 B");
    a.send({ type: "calendar", op: "get", payload: { from: dateAt(0), to: end } });
    const state = await a.waitForCalendar("state");
    expect(state.payload.from).toBe(dateAt(0));
    expect(state.payload.to).toBe(end);
    expect(state.payload.items.map((item: any) => item.id)).toEqual([event.id, reminder.id]);
    expect(state.payload.undated.map((item: any) => item.id)).toEqual([undated.id]);
    for (const item of state.payload.items) {
      expect(Object.keys(item).sort()).toEqual(ITEM_KEYS);
    }
    expect(state.payload.items[0].seriesId).toBeNull();
    expect(state.payload.items[0].done).toBe(false);
    expect(state.payload.items[0].doneAt).toBeNull();
    expect(state.payload.items[0].remindedAt).toBeNull();
    expect(state.payload.items[0].snoozeUntil).toBeNull();
    expect(state.payload.items[0].endTime).toBeNull();
    expect(state.payload.undated[0].date).toBeNull();
    expect(state.payload.undated[0].remindBefore).toBe(-1);
    expect(state.payload.diaries.map((diary: any) => diary.text)).toEqual(["前一天", "当天", "后一天"]);
    expect(state.payload.diaries[0]).toHaveProperty("id");
    expect(state.payload.diaries[0]).toHaveProperty("mood");
    expect(Array.isArray(state.payload.diaries[0].media)).toBe(true);

    // state 只发给请求方，不广播
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(b.calendarFramesOf("state")).toEqual([]);
    expect(a.calendarFramesOf("state").length).toBe(1);

    // 不传 from/to → 默认今天-30..今天+90；state 里带实际范围
    const c = await pairNew("手机 C");
    c.send({ type: "calendar", op: "get", payload: {} });
    const defaults = await c.waitForCalendar("state");
    expect(defaults.payload.from).toBe(dateAt(-30));
    expect(defaults.payload.to).toBe(dateAt(90));
    expect(defaults.payload.items.some((item: any) => item.id === event.id)).toBe(true);
  });

  it("calendar.get：排序 date ASC、startTime ASC（空最后）、createdAt ASC；并会先 ensureHorizon", async () => {
    const start = dateAt(120);
    const created = (await call("POST", "/calendar", {
      kind: "event", title: "每天", date: start, startTime: "09:00", repeat: "daily",
    })).body;
    const seriesId = created.item.seriesId;
    // 模拟 horizon 落后：删掉 start+11 及之后的行
    host.store.calendarDeleteSeriesFrom(seriesId, addCalendarDays(start, 11));
    expect(host.store.calendarSeries(seriesId).length).toBe(11);

    // 同一天内排序：09:00 → 14:00 → 无时间（最后）；选在系列起始之前的一天，避免和系列行混在一起
    const orderDay = dateAt(100);
    await call("POST", "/calendar", { kind: "task", title: "全天任务", date: orderDay });
    await call("POST", "/calendar", { kind: "event", title: "下午会", date: orderDay, startTime: "14:00" });
    await call("POST", "/calendar", { kind: "reminder", title: "早上提醒", date: orderDay, startTime: "08:00" });

    const client = await pairNew();
    client.send({ type: "calendar", op: "get", payload: { from: start, to: addCalendarDays(start, 20) } });
    const state = await client.waitForCalendar("state");
    // 请求范围超过现有 horizon 时也能补：start .. start+20 共 21 条
    expect(state.payload.items.length).toBe(21);
    expect(state.payload.items[0].date).toBe(start);
    expect(state.payload.items[20].date).toBe(addCalendarDays(start, 20));
    expect(host.store.calendarSeries(seriesId).length).toBe(731);

    // 单独看 orderDay 那天的顺序
    client.send({ type: "calendar", op: "get", payload: { from: orderDay, to: orderDay } });
    const deadline = Date.now() + 3000;
    let day = state.payload;
    while (Date.now() < deadline) {
      const frames = client.calendarFramesOf("state");
      const found = frames.find((frame) => frame.payload.from === orderDay);
      if (found) {
        day = found.payload;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(day.items.map((item: any) => item.title)).toEqual(["早上提醒", "下午会", "全天任务"]);
  });

  it("calendar.save 新建：author 强制 mobile、回 saved {ok,id,item}、广播 refresh 给所有手机、REST 可见", async () => {
    const start = dateAt(20);
    const a = await pairNew("手机 A");
    const b = await pairNew("手机 B");
    a.received.length = 0;
    b.received.length = 0;

    a.send({
      type: "calendar",
      op: "save",
      payload: { kind: "reminder", title: "吃药", date: start, startTime: "21:00", author: "pc" },
    });
    const saved = await a.waitForCalendar("saved");
    expect(saved.payload.ok).toBe(true);
    expect(saved.payload.id).toBe(saved.payload.item.id);
    expect(saved.payload.item.author).toBe("mobile"); // 新建强制 mobile，忽略传入的 author
    expect(saved.payload.item.title).toBe("吃药");
    expect(saved.payload.item.date).toBe(start);
    expect(saved.payload.item.startTime).toBe("21:00");
    expect(saved.payload.item.remindBefore).toBe(0);
    expect(saved.payload.item.remindAt).toBe(localDateTimeMs(start, "21:00"));
    expect(saved.payload.item.seriesId).toBeNull();
    expect(Object.keys(saved.payload.item).sort()).toEqual(ITEM_KEYS);
    expect(saved.payload.items).toBeUndefined();

    // 所有手机都收到 refresh（含请求方）
    await a.waitForCalendar("refresh");
    await b.waitForCalendar("refresh");

    const fromRest = await call("GET", "/calendar?from=" + start + "&to=" + start);
    expect(fromRest.body.items.map((item: any) => item.id)).toContain(saved.payload.item.id);
    expect(fromRest.body.items.find((item: any) => item.id === saved.payload.item.id).author).toBe("mobile");

    // 另一台手机重拉也能看到
    b.send({ type: "calendar", op: "get", payload: { from: start, to: start } });
    const state = await b.waitForCalendar("state", (payload) => payload.from === start);
    expect(state.payload.items.some((item: any) => item.id === saved.payload.item.id)).toBe(true);

    // 重复系列：新建回单条 + seriesId，refresh 后另一个手机 GET 能拿到展开结果
    a.send({
      type: "calendar",
      op: "save",
      payload: { kind: "event", title: "站会", date: start, startTime: "09:00", repeat: "daily" },
    });
    const seriesSaved = await a.waitForCalendar("saved", (payload) => payload.item?.title === "站会");
    expect(seriesSaved.payload.item.seriesId).toMatch(/^s_/);
    expect(seriesSaved.payload.item.repeat).toBe("daily");
    const range = await call("GET", "/calendar?from=" + start + "&to=" + addCalendarDays(start, 2));
    expect(range.body.items.filter((item: any) => item.seriesId === seriesSaved.payload.item.seriesId).length).toBe(3);
  });

  it("calendar.save 编辑：有 id=编辑（author 不变、scope 默认 single/可传 future）", async () => {
    const start = dateAt(40);
    const created = (await call("POST", "/calendar", {
      kind: "event", title: "站会", date: start, startTime: "09:00", repeat: "daily", author: "dsh",
    })).body.item;
    const seriesId = created.seriesId;
    const rows = (await call("GET", "/calendar?from=" + start + "&to=" + addCalendarDays(start, 2))).body.items;

    const client = await pairNew();
    client.received.length = 0;
    client.send({
      type: "calendar",
      op: "save",
      payload: { id: rows[1].id, title: "只改一次", startTime: "10:30", endTime: "11:00", author: "mobile" },
    });
    const saved = await client.waitForCalendar("saved");
    expect(saved.payload.ok).toBe(true);
    expect(saved.payload.id).toBe(rows[1].id);
    expect(saved.payload.item.title).toBe("只改一次");
    expect(saved.payload.item.startTime).toBe("10:30");
    expect(saved.payload.item.endTime).toBe("11:00");
    expect(saved.payload.item.author).toBe("dsh"); // 编辑不改 author
    expect(saved.payload.item.remindAt).toBe(localDateTimeMs(addCalendarDays(start, 1), "10:20"));
    await client.waitForCalendar("refresh");

    client.received.length = 0;
    client.send({
      type: "calendar",
      op: "save",
      payload: { id: rows[2].id, scope: "future", title: "从这次起", remindBefore: 0 },
    });
    const future = await client.waitForCalendar("saved", (payload) => payload.item?.title === "从这次起");
    expect(future.payload.item.id).toBe(rows[2].id);
    expect(future.payload.item.remindBefore).toBe(0);
    await client.waitForCalendar("refresh");

    const check = await call("GET", "/calendar?from=" + start + "&to=" + addCalendarDays(start, 3));
    expect(check.body.items.map((item: any) => item.title)).toEqual(["站会", "只改一次", "从这次起", "从这次起"]);
    expect(check.body.items.every((item: any) => item.seriesId === seriesId)).toBe(true);
  });

  it("calendar.save 失败：只向请求方回 calendar.error {message}，不广播 refresh、不写库", async () => {
    const start = dateAt(60);
    const a = await pairNew("手机 A");
    const b = await pairNew("手机 B");
    a.received.length = 0;
    b.received.length = 0;

    a.send({ type: "calendar", op: "save", payload: { kind: "event", title: "  ", date: start } });
    const badTitle = await a.waitForCalendar("error");
    expect(badTitle.payload.message).toContain("标题");

    a.send({ type: "calendar", op: "save", payload: { kind: "reminder", title: "吃药", date: start } });
    const noTime = await a.waitForCalendar("error", (payload) => payload.message.includes("时间"));
    expect(noTime.payload.message).toContain("提醒需要填写时间");

    a.send({ type: "calendar", op: "save", payload: { id: "c_missing", title: "x" } });
    const missing = await a.waitForCalendar("error", (payload) => payload.message.includes("不存在"));
    expect(missing.payload.message).toContain("不存在");

    a.send({ type: "calendar", op: "save", payload: { kind: "event", title: "开会", date: "2026-02-30" } });
    const badDate = await a.waitForCalendar("error", (payload) => payload.message.includes("日期"));
    expect(badDate.payload.message).toContain("日期");

    a.send({ type: "calendar", op: "dance", payload: {} });
    const unknownOp = await a.waitForCalendar("error", (payload) => payload.message.includes("不认识"));
    expect(unknownOp.payload.message).toContain("dance");

    a.send({ type: "calendar", op: "get", payload: { from: "2026-02-30", to: start } });
    // 不能用 includes("日期")：上面 badDate 的旧 error 帧也含「日期」，会先命中旧帧
    const badRange = await a.waitForCalendar("error", (payload) => payload.message.includes("from"));
    expect(badRange.payload.message).toContain("日期");
    expect(badRange.payload.message).toContain("from");

    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(a.calendarFramesOf("refresh")).toEqual([]);
    expect(b.calendarFramesOf("refresh")).toEqual([]);
    expect(b.calendarFramesOf("error")).toEqual([]); // 错误只回请求方
    const list = await call("GET", "/calendar?from=" + start + "&to=" + start);
    expect(list.body.items).toEqual([]);

    // 入站兼容带前缀写法：op="calendar.get" 也能拿到 state
    a.send({ type: "calendar", op: "calendar.get", payload: { from: start, to: start } });
    const state = await a.waitForCalendar("state", (payload) => payload.from === start);
    expect(state.payload.items).toEqual([]);
  });

  it("calendar.complete / calendar.snooze：回 saved + refresh；错误回 error", async () => {
    const start = dateAt(80);
    const reminder = (await call("POST", "/calendar", {
      kind: "reminder", title: "吃药", date: addCalendarDays(start, 1), startTime: "09:00",
    })).body.item;
    const silent = (await call("POST", "/calendar", {
      kind: "event", title: "不提醒", date: start, startTime: "09:00", remindBefore: -1,
    })).body.item;

    const client = await pairNew();
    client.received.length = 0;

    client.send({ type: "calendar", op: "complete", payload: { id: reminder.id } });
    const done = await client.waitForCalendar("saved");
    expect(done.payload).toMatchObject({ ok: true, id: reminder.id });
    expect(done.payload.item.done).toBe(true);
    expect(done.payload.item.doneAt).toBeGreaterThan(0);
    expect(done.payload.item.id).toBe(reminder.id);
    await client.waitForCalendar("refresh");

    client.received.length = 0;
    client.send({ type: "calendar", op: "complete", payload: { id: reminder.id, done: false } });
    const undone = await client.waitForCalendar("saved");
    expect(undone.payload.item.done).toBe(false);
    expect(undone.payload.item.doneAt).toBeNull();
    await client.waitForCalendar("refresh");

    client.received.length = 0;
    client.send({ type: "calendar", op: "snooze", payload: { id: reminder.id, minutes: 10 } });
    const snoozed = await client.waitForCalendar("saved");
    expect(snoozed.payload.item.snoozeUntil).toBe(reminder.remindAt);
    expect(snoozed.payload.item.remindedAt).toBeGreaterThan(0);
    expect(snoozed.payload.item.done).toBe(false);
    await client.waitForCalendar("refresh");

    const stored = await call("GET", "/calendar?from=" + addCalendarDays(start, 1) + "&to=" + addCalendarDays(start, 1));
    expect(stored.body.items[0].snoozeUntil).toBe(reminder.remindAt);

    // 错误
    client.send({ type: "calendar", op: "snooze", payload: { id: silent.id, minutes: 5 } });
    const noRemind = await client.waitForCalendar("error", (payload) => payload.message.includes("没有设置提醒"));
    expect(noRemind.payload.message).toContain("没有设置提醒");

    client.send({ type: "calendar", op: "snooze", payload: { id: reminder.id, minutes: 0 } });
    const badMinutes = await client.waitForCalendar("error", (payload) => payload.message.includes("稍后"));
    expect(badMinutes.payload.message).toContain("稍后");

    client.send({ type: "calendar", op: "complete", payload: { id: "c_missing" } });
    const missing = await client.waitForCalendar("error", (payload) => payload.message.includes("不存在"));
    expect(missing.payload.message).toContain("不存在");

    client.send({ type: "calendar", op: "complete", payload: { id: reminder.id, done: "yes" } });
    const badDone = await client.waitForCalendar("error", (payload) => payload.message.includes("done"));
    expect(badDone.payload.message).toContain("done");
  });

  it("calendar.delete：single / future 回 saved {ok,id,removed} + refresh；错误回 error", async () => {
    const start = dateAt(100);
    await call("POST", "/calendar", { kind: "event", title: "站会", date: start, startTime: "09:00", repeat: "daily" });
    const rows = (await call("GET", "/calendar?from=" + start + "&to=" + addCalendarDays(start, 3))).body.items;
    const seriesId = rows[0].seriesId;

    const client = await pairNew();
    client.received.length = 0;

    client.send({ type: "calendar", op: "delete", payload: { id: rows[1].id, scope: "single" } });
    const single = await client.waitForCalendar("saved");
    expect(single.payload).toMatchObject({ ok: true, id: rows[1].id, removed: 1 });
    await client.waitForCalendar("refresh");
    let left = (await call("GET", "/calendar?from=" + start + "&to=" + addCalendarDays(start, 3))).body.items;
    expect(left.map((item: any) => item.date)).toEqual([start, addCalendarDays(start, 2), addCalendarDays(start, 3)]);

    client.received.length = 0;
    client.send({ type: "calendar", op: "delete", payload: { id: rows[2].id, scope: "future" } });
    const future = await client.waitForCalendar("saved");
    // start+2 .. start+730 共 729 行
    expect(future.payload).toMatchObject({ ok: true, id: rows[2].id, removed: 729 });
    await client.waitForCalendar("refresh");
    left = (await call("GET", "/calendar?from=" + start + "&to=" + addCalendarDays(start, 5))).body.items;
    expect(left.map((item: any) => item.date)).toEqual([start]);
    expect(left[0].seriesId).toBeNull();
    expect(left[0].repeat).toBe("daily");
    expect(host.store.calendarSeriesIds()).not.toContain(seriesId);

    client.send({ type: "calendar", op: "delete", payload: { id: "c_missing" } });
    await client.waitForCalendar("error", (payload) => payload.message.includes("不存在"));
    client.send({ type: "calendar", op: "delete", payload: { id: rows[0].id, scope: "all" } });
    await client.waitForCalendar("error", (payload) => payload.message.includes("scope"));
    client.send({ type: "calendar", op: "delete", payload: {} });
    await client.waitForCalendar("error", (payload) => payload.message.includes("id"));
    // 没删掉剩下那条
    left = (await call("GET", "/calendar?from=" + start + "&to=" + start)).body.items;
    expect(left.length).toBe(1);
  });

  it("到点提醒只走 SSE：tick 不会向 Android 发 calendar-chat 或 refresh（手机本地通知自己排）", async () => {
    const start = dateAt(140);
    host.attachPlugin("fake-plugin");
    const reminder = (await call("POST", "/calendar", {
      kind: "reminder", title: "只走 SSE", date: start, startTime: "10:00",
    })).body.item;
    const client = await pairNew();
    client.received.length = 0;
    const events: { type: string; data?: any }[] = [];
    host.on("event", (event: { type: string; data?: any }) => events.push(event));

    await host.calendarTick(localDateTimeMs(start, "10:00"));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(host.store.calendarGet(reminder.id)?.remindedAt).toBe(localDateTimeMs(start, "10:00"));
    // host 照常发 calendar-chat（SSE 插件流）并挂 45s 兜底，但 Android WS 不会收到任何 calendar 帧
    const chat = events.find((event) => event.type === "calendar-chat");
    expect(chat?.data?.kind).toBe("due");
    expect(chat?.data?.fixedText).toBe("⏰ 提醒：只走 SSE");
    expect(host.calendar.fallbackCount).toBe(1);
    expect(client.calendarFramesOf("refresh")).toEqual([]);
    expect(client.calendarFramesOf("error")).toEqual([]);
    expect(client.received.filter((frame: any) => frame.type === "calendar").length).toBe(0);
    // 收尾：claim 掉兜底
    expect(host.claimCalendarBatch(chat?.data?.batchId)).toBe(true);
    expect(host.calendar.fallbackCount).toBe(0);
    expect(host.claimCalendarBatch("b_unknown")).toBe(false);
    host.detachPlugin();
  });
});
