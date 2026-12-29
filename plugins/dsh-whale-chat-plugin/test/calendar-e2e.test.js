import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localDate, start } from "../index.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label = "条件", timeout = 8000, interval = 20) {
  const startedAt = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - startedAt > timeout) throw new Error("等待超时：" + label);
    await sleep(interval);
  }
}

const harnesses = [];

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop();
    try {
      await harness.close();
    } catch {
      // 清理失败别掩盖用例结果
    }
  }
});

/**
 * 假鲸聊主机：临时端口（127.0.0.1:0，不占 47800-47802）+ 临时目录 + 临时日志；
 * 记录所有 HTTP 请求，能通过 SSE 推 message / calendar-chat，mock sessionController 由测试驱动。
 */
async function createHarness(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "whale-cal-e2e-"));
  const logFile = join(dir, "plugin.log");
  const fakeVoicePath = join(dir, "fake-voice.wav");
  if (options.voiceTool) writeFileSync(fakeVoicePath, Buffer.alloc(1024));
  const fakeTools = options.voiceTool
    ? {
        get(name) {
          if (name !== "voice_studio") return null;
          return {
            async execute(args) {
              if (args?.action === "voices") {
                return { voices: [{ id: "qiong", engine: "gpt", name: "琼", available: true }] };
              }
              if (args?.action === "synthesize") {
                return { file: fakeVoicePath, duration: 1.5, sampleRate: 48000 };
              }
              return {};
            },
          };
        },
      }
    : null;
  const token = "test-token-" + Math.random().toString(36).slice(2);
  const tokenFile = join(dir, "api-token");
  writeFileSync(tokenFile, token);
  const previousEnv = {
    WHALE_PLUGIN_LOG_FILE: process.env.WHALE_PLUGIN_LOG_FILE,
    APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
  };
  // 隔离：日志 / 令牌 / 家目录都指到临时目录，不碰真实插件日志和用户数据
  process.env.WHALE_PLUGIN_LOG_FILE = logFile;
  process.env.APPDATA = dir;
  process.env.LOCALAPPDATA = dir;
  process.env.USERPROFILE = dir;
  process.env.HOME = dir;

  const requests = [];
  const sseResponses = new Set();
  const conversations = options.conversations ?? [
    { id: "ai:default", kind: "ai", title: "大肥鱼" },
    { id: "ai:other", kind: "ai", title: "小助手" },
    { id: "chat", kind: "human", title: "主人" },
  ];
  const persona = options.persona ?? "你是大肥鱼，住在鲸聊里。";
  let calendarGetPayload = options.calendarGet ?? { items: [], undated: [] };
  const claimResponse = options.claimResponse ?? { ok: true, claimed: true };
  const claimStatus = options.claimStatus ?? 200;
  const failCalendarTitles = new Set(options.failCalendarTitles ?? []);
  let calendarSeq = 0;
  let messageSeq = 0;
  let uploadSeq = 0;

  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const rawBytes = Buffer.concat(chunks);
      const raw = rawBytes.toString("utf8");
      let body = null;
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      const record = {
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams.entries()),
        headers: req.headers,
        body,
        at: Date.now(),
      };
      requests.push(record);
      if (req.method === "GET" && url.pathname === "/plugin/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(": connected\n\n");
        sseResponses.add(res);
        // 注意：req 的 close 在请求体读完就会触发；SSE 断没断要看 res 的 close
        res.on("close", () => sseResponses.delete(res));
        return;
      }
      const send = (status, payload) => {
        try {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
        } catch {
          // 连接已断
        }
      };
      try {
        if (req.method === "GET" && url.pathname === "/conversations") return send(200, { conversations });
        if (req.method === "GET" && url.pathname === "/persona") return send(200, { markdown: persona });
        if (req.method === "GET" && url.pathname === "/stickers") return send(200, { stickers: [] });
        if (req.method === "GET" && url.pathname === "/behavior") return send(200, {});
        if (req.method === "GET" && url.pathname === "/health") return send(200, { ok: true });
        if (req.method === "GET" && url.pathname === "/diaries") return send(200, { diaries: [] });
        if (req.method === "GET" && url.pathname === "/history") return send(200, { messages: [] });
        if (req.method === "GET" && url.pathname === "/calendar") return send(200, calendarGetPayload);
        if (req.method === "POST" && url.pathname === "/plugin/hello") return send(200, { ok: true });
        if (req.method === "POST" && url.pathname === "/voice-options") return send(200, { ok: true });
        if (req.method === "POST" && url.pathname === "/calendar/claim") {
          if (options.claimGate) {
            try {
              await options.claimGate(record);
            } catch {
              // 门坏了也继续响应
            }
          }
          if (claimStatus !== 200) return send(claimStatus, { error: "claim failed" });
          return send(200, claimResponse);
        }
        if (req.method === "POST" && url.pathname === "/calendar") {
          if (failCalendarTitles.has(String(body?.title ?? ""))) return send(500, { error: "mock create failed" });
          calendarSeq += 1;
          return send(200, { ok: true, item: { id: "cal-" + calendarSeq, ...body }, created: 1 });
        }
        if (req.method === "POST" && url.pathname === "/diaries") {
          return send(200, { ok: true, diary: { id: "diary-1", ...body } });
        }
        if (req.method === "POST" && url.pathname === "/reply") {
          messageSeq += 1;
          return send(200, { ok: true, message: { id: "msg-" + messageSeq } });
        }
        if (req.method === "POST" && url.pathname === "/upload") {
          uploadSeq += 1;
          return send(200, {
            id: "media-" + uploadSeq,
            name: url.searchParams.get("name") ?? "file",
            size: rawBytes.length,
            mime: url.searchParams.get("mime") ?? "application/octet-stream",
          });
        }
        if (req.method === "POST" && url.pathname === "/send-media") {
          messageSeq += 1;
          return send(200, { message: { id: "msg-" + messageSeq, ...body } });
        }
        if (req.method === "POST" && url.pathname === "/task") {
          if (body?.removed === true) return send(200, { ok: true, removed: body.id ?? null });
          return send(200, { ok: true, task: { id: body?.id, ...body } });
        }
        if (req.method === "POST" && url.pathname === "/message/delete") return send(200, { ok: true });
        return send(404, { error: "not found " + url.pathname });
      } catch (error) {
        send(500, { error: String(error) });
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  // mock DSH：sessionController + session/event 监听，prompt 由测试用 call.respond / call.emitText 驱动
  const listeners = [];
  const prompts = [];
  const cancels = [];
  const createdSessions = [];
  let sessionSeq = 0;
  const emit = (sessionId, event) => {
    for (const listener of listeners) {
      try {
        listener({ id: sessionId }, event);
      } catch {
        // 忽略
      }
    }
  };
  const ctx = {
    sessionController: {
      async create(opts) {
        sessionSeq += 1;
        const sessionId = "sess-" + sessionSeq;
        createdSessions.push({ sessionId, opts });
        return { sessionId };
      },
      prompt(payload, signal) {
        return new Promise((resolve, reject) => {
          const call = {
            payload,
            signal,
            at: Date.now(),
            index: prompts.length,
            aborted: false,
            settled: false,
            resolve: (value) => {
              call.settled = true;
              resolve(value);
            },
            reject: (error) => {
              if (call.settled) return;
              call.settled = true;
              reject(error);
            },
          };
          call.emitText = (text) =>
            emit(payload.sessionId, {
              type: "assistant/message",
              data: { message: { content: [{ type: "text", text }] } },
            });
          call.emitTurnEnd = () => emit(payload.sessionId, { type: "turn/end" });
          call.emitPresented = (files) =>
            emit(payload.sessionId, {
              type: "deliverables/presented",
              data: { turn: 1, callId: "call-present", files },
            });
          call.respond = (text) => {
            if (text) call.emitText(text);
            call.emitTurnEnd();
            call.resolve({ ok: true });
          };
          prompts.push(call);
          if (signal) {
            if (signal.aborted) {
              call.aborted = true;
              call.reject(new Error("aborted"));
              return;
            }
            signal.addEventListener(
              "abort",
              () => {
                call.aborted = true;
                call.reject(new Error("aborted"));
              },
              { once: true },
            );
          }
        });
      },
      async cancel(arg) {
        cancels.push(arg);
        return { ok: true };
      },
    },
    on(event, handler) {
      if (event === "session/event") listeners.push(handler);
      return () => {};
    },
    inject() {},
    get(name) {
      if (name === "tools") return fakeTools;
      return null;
    },
  };

  const config = {
    api: "http://127.0.0.1:" + port,
    apiTokenFile: tokenFile,
    workspace: dir,
    pollMs: 200,
    diaryCatchUpDelayMs: 600000,
    diaryHour: 23,
    diaryMinute: 59,
    proactiveMaxPerDay: 0,
    // 关掉拟人节奏，测试快且确定
    ignoreRate: 0,
    observeMinMs: 0,
    observeMaxMs: 0,
    typoRate: 0,
    recallRate: 0,
    gapMinMs: 0,
    gapMaxMs: 0,
    asrEnabled: false,
    imageSource: "off",
    calendarTurnTimeoutMs: 5000,
    ...(options.config ?? {}),
  };
  const handle = start(ctx, config);

  const readLog = () => {
    try {
      return readFileSync(logFile, "utf8");
    } catch {
      return "";
    }
  };
  const pushEvent = (event) => {
    const payload = "data: " + JSON.stringify(event) + "\n\n";
    let sent = 0;
    for (const res of sseResponses) {
      try {
        res.write(payload);
        sent += 1;
      } catch {
        // 连接已断
      }
    }
    return sent;
  };
  let messageId = 0;
  const sendUserText = (chatId, text) => {
    messageId += 1;
    return pushEvent({
      type: "message",
      data: {
        id: "u-" + messageId,
        chatId,
        sender: "pc",
        type: "text",
        seq: messageId,
        ts: Date.now(),
        payload: { type: "text", text },
      },
    });
  };
  const pushCalendarChat = (data) => pushEvent({ type: "calendar-chat", data });
  const closeSse = () => {
    for (const res of [...sseResponses]) {
      try {
        res.end();
      } catch {
        // 已断
      }
      sseResponses.delete(res);
    }
  };
  const replies = () =>
    requests.filter((r) => r.method === "POST" && r.path === "/reply").map((r) => r.body);
  const uploads = () =>
    requests.filter((r) => r.method === "POST" && r.path === "/upload").map((r) => r);
  const sentMedia = () =>
    requests.filter((r) => r.method === "POST" && r.path === "/send-media").map((r) => r.body);
  const taskPosts = () =>
    requests.filter((r) => r.method === "POST" && r.path === "/task").map((r) => r.body);
  const calendarPosts = () =>
    requests.filter((r) => r.method === "POST" && r.path === "/calendar").map((r) => r.body);
  const claims = () =>
    requests.filter((r) => r.method === "POST" && r.path === "/calendar/claim").map((r) => r.body);
  const calendarGets = () =>
    requests.filter((r) => r.method === "GET" && r.path === "/calendar").map((r) => r.query);
  const diaryPosts = () =>
    requests.filter((r) => r.method === "POST" && r.path === "/diaries").map((r) => r.body);
  const waitOnline = () =>
    waitFor(() => readLog().includes("客户端已连接"), "插件上线（SSE 已连接）");
  const waitPrompt = (predicate, label = "prompt") => waitFor(() => prompts.find(predicate), label);

  const close = async () => {
    try {
      await handle.stop();
    } catch {
      // 停不下来也继续清理
    }
    closeSse();
    await new Promise((resolve) => {
      try {
        server.closeAllConnections?.();
      } catch {
        // 旧 Node 没有
      }
      server.close(() => resolve());
      setTimeout(resolve, 800);
    });
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 临时目录清不掉无所谓
    }
  };

  const harness = {
    dir,
    logFile,
    token,
    port,
    requests,
    prompts,
    cancels,
    createdSessions,
    readLog,
    pushCalendarChat,
    sendUserText,
    closeSse,
    replies,
    uploads,
    sentMedia,
    taskPosts,
    calendarPosts,
    claims,
    calendarGets,
    diaryPosts,
    waitOnline,
    waitPrompt,
    waitFor,
    close,
    setCalendarGet(next) {
      calendarGetPayload = next;
    },
  };
  harnesses.push(harness);
  return harness;
}

function dueEvent(batchId, fixedText, overrides = {}) {
  const today = localDate(new Date());
  return {
    batchId,
    kind: "due",
    chatId: "ai:default",
    items: [
      {
        id: "c-1",
        kind: "reminder",
        title: "吃药",
        note: "饭后吃",
        date: today,
        startTime: "21:00",
        endTime: null,
        remindBefore: 0,
        repeat: "none",
        done: false,
        author: "pc",
      },
    ],
    fixedText,
    ...overrides,
  };
}

function morningEvent(batchId, fixedText) {
  const today = localDate(new Date());
  return {
    batchId,
    kind: "morning",
    chatId: "ai:default",
    date: today,
    items: [
      { id: "m-1", kind: "event", title: "开会", note: "", date: today, startTime: "14:00", endTime: "15:00", done: false },
      { id: "m-2", kind: "reminder", title: "吃药", note: "", date: today, startTime: "21:00", endTime: null, done: false },
    ],
    fixedText,
  };
}

const fixedFor = (title) => "⏰ 提醒：" + title;

describe("e2e：聊天里创建日历 + 查询注入", () => {
  it("命中日历意图才注入规则和 7 天清单；模型指令落库、从回复里移除、确认；普通聊天不注入", async () => {
    const now = new Date();
    const today = localDate(now);
    const tomorrow = localDate(now, 1);
    const h = await createHarness({
      calendarGet: {
        items: [
          { kind: "event", title: "开会", date: tomorrow, startTime: "14:00", endTime: "15:00", done: false, createdAt: 1 },
          { kind: "reminder", title: "吃药", date: tomorrow, startTime: "21:00", done: false, createdAt: 2 },
        ],
        undated: [{ kind: "task", title: "买牛奶", date: null, startTime: null, done: false, createdAt: 3 }],
      },
    });
    await h.waitOnline();
    // 版本 0.4.0：hello 里要带上
    expect(h.requests.find((r) => r.path === "/plugin/hello").body).toEqual({ name: "dsh-whale-chat", version: "0.4.0" });

    h.sendUserText("ai:default", "明天有什么安排？顺便提醒我明天晚上九点吃药");
    const firstPrompt = await h.waitPrompt((p) => p.index === 0);
    const promptText = firstPrompt.payload.content[0].text;
    expect(firstPrompt.payload.mode).toBe("queue");
    expect(promptText).toContain("【日历】");
    expect(promptText).toContain("[提醒 " + tomorrow + " 21:00] 吃药");
    expect(promptText).toContain("[日程 " + tomorrow + " 14:00-15:00] 开会");
    expect(promptText).toContain("[任务] 买牛奶");
    expect(promptText).toContain("不要调用任何工具");
    expect(promptText).toContain("不要用 [日记] 代替");
    expect(promptText).toContain("【日历·接下来】");
    expect(promptText).toContain("14:00-15:00 开会（日程）");
    expect(promptText).toContain("21:00 吃药（提醒）");
    expect(promptText).toContain("无日期 买牛奶（任务）");
    expect(promptText).toContain("主人说：\n明天有什么安排？顺便提醒我明天晚上九点吃药");
    expect(promptText).toContain("【写日记】"); // 原有日记规则照旧
    await h.waitFor(() => h.calendarGets().some((q) => q.to === localDate(now, 6)), "拉取接下来 7 天");
    expect(h.calendarGets().find((q) => q.to === localDate(now, 6))).toEqual({ from: today, to: localDate(now, 6) });
    // v1.4：每次 handle 还会拉当天节日/节气（按天缓存；这份 mock 没给 days，视为没有节日）
    await h.waitFor(() => h.calendarGets().some((q) => q.from === today && q.to === today), "拉取当天节日");

    // 模型回复：先一句话 + 4 条指令（其中两条写在同一行）
    firstPrompt.respond(
      [
        "好，记下了",
        "[提醒 明天 21:00] 吃药 [日程 明天 14:00-15:00] 开会",
        "[任务] 买牛奶",
        "[任务 明天 18:00 重复=每周 提前=30] 交周报",
      ].join("\n"),
    );
    await h.waitFor(() => h.replies().length >= 1, "聊天回复");
    await h.waitFor(() => h.calendarPosts().length === 4, "4 条日历落库");
    expect(h.calendarPosts()).toEqual([
      { kind: "reminder", title: "吃药", date: tomorrow, startTime: "21:00", endTime: null, remindBefore: 0, repeat: "none", author: "dsh" },
      { kind: "event", title: "开会", date: tomorrow, startTime: "14:00", endTime: "15:00", remindBefore: 10, repeat: "none", author: "dsh" },
      { kind: "task", title: "买牛奶", date: null, startTime: null, endTime: null, remindBefore: -1, repeat: "none", author: "dsh" },
      { kind: "task", title: "交周报", date: tomorrow, startTime: "18:00", endTime: null, remindBefore: 30, repeat: "weekly", author: "dsh" },
    ]);
    await sleep(80);
    expect(h.replies()).toEqual([{ chatId: "ai:default", text: "好，记下了" }]);
    for (const reply of h.replies()) {
      expect(reply.text).not.toContain("[提醒");
      expect(reply.text).not.toContain("[日程");
      expect(reply.text).not.toContain("[任务");
      expect(reply.text).not.toContain("2026-");
    }
    // 落库发生在回复之前
    const firstReplyAt = h.requests.find((r) => r.path === "/reply").at;
    expect(Math.max(...h.requests.filter((r) => r.path === "/calendar").map((r) => r.at))).toBeLessThanOrEqual(firstReplyAt);

    // 普通聊天：不注入日历规则、不拉日历
    h.sendUserText("ai:default", "在吗");
    const secondPrompt = await h.waitPrompt((p) => p.index === 1);
    const plainText = secondPrompt.payload.content[0].text;
    expect(plainText).not.toContain("【日历】");
    expect(plainText).not.toContain("【日历·接下来】");
    expect(plainText).toContain("主人说：\n在吗");
    expect(plainText).toContain("【写日记】");
    expect(h.calendarGets().filter((q) => q.to === localDate(now, 6))).toHaveLength(1);
    expect(h.calendarGets().filter((q) => q.from === today && q.to === today)).toHaveLength(1);
    secondPrompt.respond("在的");
    await h.waitFor(() => h.replies().length === 2, "第二条回复");
    expect(h.replies()[1]).toEqual({ chatId: "ai:default", text: "在的" });

    // 所有请求都带了主机令牌
    for (const request of h.requests) {
      expect(request.headers["x-whale-token"], request.method + " " + request.path).toBe(h.token);
    }
  }, 20000);
});

describe("e2e：指令失败 / 非法指令 / 只写指令时的回复", () => {
  it("部分失败照常确认并记日志；全失败提示重试；非法指令不落库不泄漏；只写指令补「记下了」", async () => {
    const h = await createHarness({ failCalendarTitles: ["交周报"] });
    await h.waitOnline();

    // 1) 部分失败：吃药成功、交周报 500 → 回「好」，日志记失败，原文不泄漏
    h.sendUserText("ai:default", "提醒我明天九点吃药，再帮我记一下交周报");
    const p1 = await h.waitPrompt((p) => p.index === 0);
    p1.respond("好\n[提醒 明天 21:00] 吃药\n[任务 明天 18:00] 交周报");
    await h.waitFor(() => h.replies().length === 1, "部分失败后的回复");
    await h.waitFor(() => h.calendarPosts().length === 2, "两条都尝试落库");
    expect(h.replies()).toEqual([{ chatId: "ai:default", text: "好" }]);
    expect(h.readLog()).toContain("日历指令落库失败");
    expect(h.readLog()).toContain("交周报");

    // 2) 只有非法指令：不落库，提示重试，指令原文不泄漏
    h.sendUserText("ai:default", "提醒我明天吃药");
    const p2 = await h.waitPrompt((p) => p.index === 1);
    p2.respond("好的\n[提醒 明天 25:00] 吃药");
    await h.waitFor(() => h.replies().length === 2, "非法指令后的提示");
    expect(h.calendarPosts()).toHaveLength(2);
    expect(h.replies()[1]).toEqual({ chatId: "ai:default", text: "日历没记上，等会儿再试一次？" });
    expect(h.readLog()).toContain("日历指令格式不合法");
    expect(h.readLog()).toContain("日历指令格式都不合法");
    expect(h.replies()[1].text).not.toContain("25:00");
    expect(h.replies()[1].text).not.toContain("提醒");

    // 3) 指令都合法但主机全部失败：提示重试
    h.sendUserText("ai:default", "明天下午六点提醒我交周报");
    const p3 = await h.waitPrompt((p) => p.index === 2);
    p3.respond("[任务 明天 18:00] 交周报");
    await h.waitFor(() => h.replies().length === 3, "全部失败后的提示");
    expect(h.replies()[2]).toEqual({ chatId: "ai:default", text: "日历没记上，等会儿再试一次？" });
    expect(h.readLog()).toContain("日历指令全部失败");

    // 4) 只写了指令、没有别的话：补发「记下了」
    h.sendUserText("ai:default", "帮我记一下买牛奶");
    const p4 = await h.waitPrompt((p) => p.index === 3);
    p4.respond("[任务] 买牛奶");
    await h.waitFor(() => h.replies().length === 4, "默认确认");
    expect(h.replies()[3]).toEqual({ chatId: "ai:default", text: "记下了" });
    expect(h.calendarPosts()).toHaveLength(4); // 吃药、交周报(失败)、交周报(失败)、买牛奶
    expect(h.calendarPosts()[3].title).toBe("买牛奶");
    expect(h.calendarPosts()[3].author).toBe("dsh");

    for (const reply of h.replies()) {
      expect(reply.text).not.toContain("[提醒");
      expect(reply.text).not.toContain("[日程");
      expect(reply.text).not.toContain("[任务");
    }
  }, 20000);
});

describe("e2e：到点 AI 提醒（calendar-chat）", () => {
  it("先 claim → 用同一个会话生成 → 清理输出后 replyText 精确发一条；新会话带人设", async () => {
    const h = await createHarness();
    await h.waitOnline();
    const fixedText = "⏰ 提醒：吃药";
    h.pushCalendarChat(dueEvent("batch-due-1", fixedText));
    const call = await h.waitPrompt((p) => p.index === 0);

    // claim 在 prompt 之前
    await h.waitFor(() => h.claims().length === 1, "claim");
    expect(h.claims()[0]).toEqual({ batchId: "batch-due-1" });
    const claimAt = h.requests.find((r) => r.path === "/calendar/claim").at;
    expect(claimAt).toBeLessThanOrEqual(call.at);
    expect(h.calendarPosts()).toHaveLength(0);
    expect(h.calendarGets()).toHaveLength(0);

    // 新会话：先把人设拼在最前
    expect(h.createdSessions).toHaveLength(1);
    expect(h.createdSessions[0].opts.title).toBe("鲸聊 · 大肥鱼");
    const promptText = call.payload.content[0].text;
    expect(promptText.startsWith("你是大肥鱼，住在鲸聊里。")).toBe(true);
    expect(promptText).toContain("【自动提醒】");
    expect(promptText).toContain("不是在和主人聊天");
    expect(promptText).toContain("只写 1 句");
    expect(promptText).toContain("- [提醒] 吃药｜" + localDate(new Date()) + " 21:00｜备注：饭后吃");
    expect(promptText).toContain("不要调用任何工具");
    expect(promptText).toContain("[日历]/[日记]/[表情]/[说]/[Skip]");
    expect(call.payload.mode).toBe("queue");
    expect(call.payload.sessionId).toBe("sess-1");

    // 模型输出带称呼前缀 / 表情标记 / 空格：清理后精确发一条，不拆气泡、不撤回
    call.respond("大肥鱼：该吃药啦 [表情:抱抱] 别忘了喝水");
    await h.waitFor(() => h.replies().length >= 1, "AI 回复");
    await sleep(180);
    expect(h.replies()).toEqual([{ chatId: "ai:default", text: "该吃药啦 别忘了喝水" }]);
    expect(h.requests.filter((r) => r.path === "/message/delete")).toHaveLength(0);
    expect(h.readLog()).toContain("日历提醒 AI 成功");
    expect(h.readLog()).toContain("batch=batch-due-1");
    expect(h.readLog()).toMatch(/日历提醒 AI 成功（\d+ms）/);
  }, 20000);

  it("早报：按 morning 生成 1~3 句，清单是今天安排；同一 batchId 重复推送只处理一次", async () => {
    const h = await createHarness();
    await h.waitOnline();
    const fixedText = "☀️ 今天有 2 件事：\n· 14:00-15:00 开会（日程）\n· 21:00 吃药（提醒）";
    h.pushCalendarChat(morningEvent("batch-morning-1", fixedText));
    const call = await h.waitPrompt((p) => p.index === 0);
    const promptText = call.payload.content[0].text;
    expect(promptText).toContain("【早报】");
    expect(promptText).toContain("不是在和主人聊天");
    expect(promptText).toContain("1~3 句");
    expect(promptText).toContain("早上");
    expect(promptText).toContain("- [日程] 开会｜" + localDate(new Date()) + " 14:00-15:00");
    expect(promptText).toContain("- [提醒] 吃药｜" + localDate(new Date()) + " 21:00");
    expect(promptText).toContain("不要调用任何工具");
    call.respond("早上好呀，今天下午两点开会，晚上九点记得吃药");
    await h.waitFor(() => h.replies().length === 1, "早报回复");
    expect(h.replies()[0]).toEqual({ chatId: "ai:default", text: "早上好呀，今天下午两点开会，晚上九点记得吃药" });

    // 同一 batchId 再推一次：不 claim、不再调模型、不再发
    h.pushCalendarChat(morningEvent("batch-morning-1", fixedText));
    await sleep(250);
    expect(h.claims()).toHaveLength(1);
    expect(h.prompts).toHaveLength(1);
    expect(h.replies()).toHaveLength(1);
    expect(h.readLog()).toContain("重复事件");
  }, 20000);

  it("目标不是 AI 会话 / 找不到会话：直接发 host 的 fixedText，不 claim、不调模型；不完整事件忽略", async () => {
    const h = await createHarness();
    await h.waitOnline();
    const fixed1 = fixedFor("吃药");
    h.pushCalendarChat(dueEvent("b-human", fixed1, { chatId: "chat" }));
    await h.waitFor(() => h.replies().length === 1, "非 AI 会话回退");
    expect(h.replies()[0]).toEqual({ chatId: "chat", text: fixed1 });
    expect(h.claims()).toHaveLength(0);
    expect(h.prompts).toHaveLength(0);
    expect(h.readLog()).toContain("目标不是 AI 会话");

    const fixed2 = fixedFor("开会");
    h.pushCalendarChat(dueEvent("b-ghost", fixed2, { chatId: "ghost" }));
    await h.waitFor(() => h.replies().length === 2, "找不到会话回退");
    expect(h.replies()[1]).toEqual({ chatId: "ghost", text: fixed2 });
    expect(h.claims()).toHaveLength(0);

    // 不完整事件：忽略，不产生任何请求
    const before = h.requests.length;
    h.pushCalendarChat({ batchId: "broken", kind: "due" });
    await sleep(200);
    expect(h.requests.slice(before).filter((r) => r.path === "/reply" || r.path === "/calendar/claim")).toHaveLength(0);
    expect(h.readLog()).toContain("事件不完整");
  }, 20000);

  it("claim 失败也继续尝试 AI", async () => {
    const h = await createHarness({ claimStatus: 500 });
    await h.waitOnline();
    h.pushCalendarChat(dueEvent("b-claim-fail", "⏰ 提醒：吃药"));
    const call = await h.waitPrompt((p) => p.index === 0);
    expect(h.claims()).toHaveLength(1);
    expect(h.readLog()).toContain("claim 失败");
    call.respond("该吃药啦");
    await h.waitFor(() => h.replies().length === 1, "claim 失败后的 AI 回复");
    expect(h.replies()).toEqual([{ chatId: "ai:default", text: "该吃药啦" }]);
  }, 20000);
});

describe("e2e：串行队列 / 不阻塞消息流", () => {
  it("calendar-chat 串行处理；第一条生成时消息流照常处理其它会话的消息；第二条等第一条结束才 claim", async () => {
    const h = await createHarness({ config: { calendarTurnTimeoutMs: 8000 } });
    await h.waitOnline();
    h.pushCalendarChat(dueEvent("b-serial-1", "⏰ 提醒：吃药"));
    const cal1 = await h.waitPrompt((p) => p.index === 0);
    expect(cal1.payload.content[0].text).toContain("【自动提醒】");
    expect(h.claims()).toHaveLength(1);

    // 第一条还卡着时：再推一条 calendar-chat（排队），并给另一个 AI 会话发消息（消息流不能被挡住）
    h.pushCalendarChat(morningEvent("b-serial-2", "☀️ 今天有 2 件事"));
    h.sendUserText("ai:other", "在吗");
    const userCall = await h.waitPrompt((p) => p.index === 1);
    expect(userCall.payload.content[0].text).toContain("主人说：\n在吗");
    expect(userCall.payload.content[0].text).not.toContain("【自动提醒】");
    expect(cal1.settled).toBe(false);
    expect(h.claims()).toHaveLength(1); // 第二条还没 claim
    expect(h.prompts).toHaveLength(2);
    expect(h.createdSessions.map((s) => s.opts.title)).toEqual(["鲸聊 · 大肥鱼", "鲸聊 · 小助手"]);

    userCall.respond("在的");
    await h.waitFor(() => h.replies().some((r) => r.text === "在的"), "另一会话的回复");
    expect(h.claims()).toHaveLength(1);

    // 第一条结束 → 第二条才开始 claim + 调模型
    cal1.respond("该吃药啦");
    await h.waitFor(() => h.replies().some((r) => r.text === "该吃药啦"), "第一条 AI 回复");
    await h.waitFor(() => h.claims().length === 2, "第二条 claim");
    await h.waitFor(() => h.prompts.length === 3, "第二条 prompt");
    const cal2 = h.prompts[2];
    expect(cal2.payload.content[0].text).toContain("【早报】");
    const firstAiReplyAt = h.requests.find((r) => r.path === "/reply" && r.body.text === "该吃药啦").at;
    const secondClaimAt = h.requests.filter((r) => r.path === "/calendar/claim")[1].at;
    expect(secondClaimAt).toBeGreaterThanOrEqual(firstAiReplyAt);
    expect(h.claims().map((c) => c.batchId)).toEqual(["b-serial-1", "b-serial-2"]);

    cal2.respond("早上好呀，今天下午两点开会");
    await h.waitFor(() => h.replies().length === 3, "早报回复");
    expect(h.replies().map((r) => r.text)).toEqual(["在的", "该吃药啦", "早上好呀，今天下午两点开会"]);
    expect(h.cancels).toHaveLength(0);
  }, 25000);
});

describe("e2e：用户消息与日历自动 turn 的并发保护", () => {
  it("用户消息在日历 turn 进行中到达：等它结束再进模型，回复不串 bucket", async () => {
    const h = await createHarness({ config: { calendarTurnTimeoutMs: 8000 } });
    await h.waitOnline();
    h.pushCalendarChat(dueEvent("b-wait", "⏰ 提醒：吃药"));
    const cal = await h.waitPrompt((p) => p.index === 0);

    h.sendUserText("ai:default", "在吗");
    await h.waitFor(() => h.readLog().includes("等它结束再回主人消息"), "主人消息等待日历 turn");
    await sleep(150);
    expect(h.prompts).toHaveLength(1); // 主人消息还没开始调模型
    expect(h.cancels).toHaveLength(0);

    cal.respond("该吃药啦");
    await h.waitFor(() => h.replies().some((r) => r.text === "该吃药啦"), "日历 AI 回复");
    const userCall = await h.waitPrompt((p) => p.index === 1);
    expect(userCall.payload.content[0].text).toContain("主人说：\n在吗");
    expect(userCall.payload.content[0].text).not.toContain("【自动提醒】");
    expect(userCall.payload.sessionId).toBe("sess-1");
    userCall.respond("在的");
    await h.waitFor(() => h.replies().length === 2, "用户回复");
    expect(h.replies().map((r) => r.text)).toEqual(["该吃药啦", "在的"]);
    expect(h.cancels).toHaveLength(0);
    expect(h.readLog()).toContain("日历提醒 AI 成功");
  }, 25000);

  it("等太久：取消日历自动 turn + 回退 fixedText，然后主人消息先走", async () => {
    const h = await createHarness({ config: { calendarTurnTimeoutMs: 900 } });
    await h.waitOnline();
    const fixedText = "⏰ 提醒：吃药";
    h.pushCalendarChat(dueEvent("b-preempt", fixedText));
    const cal = await h.waitPrompt((p) => p.index === 0);

    h.sendUserText("ai:default", "在吗");
    // 等待 450ms 超时 → preempt（abort + cancelSession）→ 固定文案先发 → 主人消息再进模型
    await h.waitFor(() => h.replies().some((r) => r.text === fixedText), "抢占后的固定文案");
    const userCall = await h.waitPrompt((p) => p.index === 1);
    expect(cal.aborted).toBe(true);
    expect(h.cancels.length).toBeGreaterThanOrEqual(1);
    expect(h.cancels[0]).toEqual({ sessionId: "sess-1" });
    expect(h.readLog()).toContain("取消它，主人消息先走");
    expect(h.readLog()).toContain("AI 失败回退固定文案");
    expect(h.readLog()).toContain("batch=b-preempt");
    expect(userCall.payload.content[0].text).toContain("主人说：\n在吗");
    expect(userCall.payload.content[0].text).not.toContain("【自动提醒】");

    userCall.respond("在的");
    await h.waitFor(() => h.replies().length === 2, "用户回复");
    await sleep(150);
    expect(h.replies().map((r) => r.text)).toEqual([fixedText, "在的"]);
    const fixedAt = h.requests.find((r) => r.path === "/reply" && r.body.text === fixedText).at;
    const userReplyAt = h.requests.find((r) => r.path === "/reply" && r.body.text === "在的").at;
    expect(fixedAt).toBeLessThan(userReplyAt);
  }, 25000);

  it("会话正忙（用户 turn 正在生成）时日历到点：claim 后立即回退 fixedText，不覆盖用户 bucket", async () => {
    let releaseClaim;
    const claimGate = new Promise((resolve) => {
      releaseClaim = resolve;
    });
    const h = await createHarness({
      config: { calendarTurnTimeoutMs: 5000 },
      claimGate: () => claimGate,
    });
    await h.waitOnline();
    const fixedText = "⏰ 提醒：吃药";
    h.pushCalendarChat(dueEvent("b-busy", fixedText));
    await h.waitFor(() => h.claims().length === 1, "claim 到达（被卡住）");

    // claim 还没返回时，主人先发了消息，用户 turn 正在生成（prompt 挂起）
    h.sendUserText("ai:default", "在吗");
    const userCall = await h.waitPrompt((p) => p.index === 0);
    expect(userCall.payload.content[0].text).toContain("主人说：\n在吗");
    expect(h.prompts).toHaveLength(1);

    releaseClaim();
    await h.waitFor(() => h.replies().some((r) => r.text === fixedText), "忙时回退固定文案");
    await sleep(120);
    expect(h.prompts).toHaveLength(1); // 日历没有调模型
    expect(h.readLog()).toContain("会话正忙");
    expect(h.calendarPosts()).toHaveLength(0);

    // 用户 turn 的 bucket 没被抢：回复照常回到用户消息
    userCall.respond("在的");
    await h.waitFor(() => h.replies().length === 2, "用户回复");
    await sleep(100);
    expect(h.replies().map((r) => r.text)).toEqual([fixedText, "在的"]);
    expect(h.replies().map((r) => r.chatId)).toEqual(["ai:default", "ai:default"]);
  }, 25000);

  it("客户端关闭（SSE 断开）：取消自动 turn，不发固定文案", async () => {
    const h = await createHarness({ config: { calendarTurnTimeoutMs: 5000 } });
    await h.waitOnline();
    const fixedText = "⏰ 提醒：吃药";
    h.pushCalendarChat(dueEvent("b-offline", fixedText));
    const cal = await h.waitPrompt((p) => p.index === 0);
    expect(cal.settled).toBe(false);

    h.closeSse();
    await h.waitFor(() => h.readLog().includes("客户端已关闭"), "插件进入离线");
    await h.waitFor(() => h.readLog().includes("不回退固定文案"), "关闭后不回退固定文案");
    await sleep(250);
    expect(cal.aborted).toBe(true);
    expect(h.cancels.length).toBeGreaterThanOrEqual(1);
    expect(h.cancels[0]).toEqual({ sessionId: "sess-1" });
    expect(h.replies()).toHaveLength(0);
    expect(h.claims()).toHaveLength(1);
  }, 25000);
});

describe("e2e：日历指令与 [日记] 共存", () => {
  it("优先落日历、去掉指令后继续写日记；回复里不带任何指令原文", async () => {
    const h = await createHarness();
    await h.waitOnline();
    const today = localDate(new Date());
    const tomorrow = localDate(new Date(), 1);
    h.sendUserText("ai:default", "提醒我明天九点吃药，顺便写篇日记");
    const call = await h.waitPrompt((p) => p.index === 0);
    call.respond(
      ["好，记下了", "[提醒 明天 21:00] 吃药", "[日记] 今天和主人聊了天，心情很好。"].join("\n"),
    );
    await h.waitFor(() => h.calendarPosts().length === 1, "日历落库");
    await h.waitFor(() => h.diaryPosts().length === 1, "日记落库");
    await h.waitFor(() => h.replies().length === 1, "回复");
    expect(h.calendarPosts()[0]).toEqual({
      kind: "reminder",
      title: "吃药",
      date: tomorrow,
      startTime: "21:00",
      endTime: null,
      remindBefore: 0,
      repeat: "none",
      author: "dsh",
    });
    expect(h.diaryPosts()[0]).toMatchObject({ date: today, author: "dsh", mood: "", media: [] });
    expect(h.diaryPosts()[0].text).toBe("今天和主人聊了天，心情很好");
    expect(h.replies()).toEqual([{ chatId: "ai:default", text: "好，记下了" }]);
    for (const reply of h.replies()) {
      expect(reply.text).not.toContain("[提醒");
      expect(reply.text).not.toContain("[日记");
    }
  }, 20000);
});

describe("e2e：超时 / 空文本 / 异常都回退 fixedText", () => {
  it("模型超时、空文本、抛异常都 cancelSession 并回退 host 的 fixedText", async () => {
    const h = await createHarness({ config: { calendarTurnTimeoutMs: 300 } });
    await h.waitOnline();

    // 1) 超时：prompt 一直不结束
    const fixed1 = "⏰ 提醒：超时";
    h.pushCalendarChat(dueEvent("b-timeout", fixed1));
    await h.waitPrompt((p) => p.index === 0);
    await h.waitFor(() => h.replies().some((r) => r.text === fixed1), "超时回退");
    // 回退日志是在 reply 的 HTTP 响应之后才写，等日志出现再断言，避免 CI 上抢跑
    await h.waitFor(() => h.readLog().includes("超时（300ms）"), "超时日志");
    expect(h.readLog()).toContain("超时（300ms）");
    await h.waitFor(() => h.cancels.length >= 1, "超时取消 session");

    // 2) 空文本：turn/end 了但没有 assistant 文本
    const fixed2 = "⏰ 提醒：空文本";
    h.pushCalendarChat(dueEvent("b-empty", fixed2));
    const emptyCall = await h.waitPrompt((p) => p.index === 1);
    emptyCall.respond("");
    await h.waitFor(() => h.replies().some((r) => r.text === fixed2), "空文本回退");
    await h.waitFor(() => h.readLog().includes("模型没有返回文本"), "空文本日志");
    expect(h.readLog()).toContain("模型没有返回文本");
    await h.waitFor(() => h.cancels.length >= 2, "空文本取消 session");

    // 3) 异常：prompt reject
    const fixed3 = "⏰ 提醒：异常";
    h.pushCalendarChat(dueEvent("b-error", fixed3));
    const errorCall = await h.waitPrompt((p) => p.index === 2);
    errorCall.reject(new Error("mock 模型挂了"));
    await h.waitFor(() => h.replies().some((r) => r.text === fixed3), "异常回退");
    await h.waitFor(() => h.readLog().includes("模型调用异常"), "异常日志");
    expect(h.readLog()).toContain("模型调用异常");
    await h.waitFor(() => h.cancels.length >= 3, "异常取消 session");
    await h.waitFor(
      () =>
        h.readLog().includes("batch=b-timeout") &&
        h.readLog().includes("batch=b-empty") &&
        h.readLog().includes("batch=b-error"),
      "回退日志",
    );
    await sleep(120);
    expect(h.replies().map((r) => r.text)).toEqual([fixed1, fixed2, fixed3]);
    expect(h.replies().map((r) => r.chatId)).toEqual(["ai:default", "ai:default", "ai:default"]);
    expect(h.cancels).toHaveLength(3);
    expect(h.cancels.every((c) => c.sessionId === "sess-1")).toBe(true);
    expect(h.readLog()).toContain("日历提醒 AI 失败回退固定文案");
    expect(h.readLog()).toContain("batch=b-timeout");
    expect(h.readLog()).toContain("batch=b-empty");
    expect(h.readLog()).toContain("batch=b-error");
  }, 25000);
});

describe("e2e：大肥鱼发文件（DSH present 交付物）", () => {
  it("present 的文件自动上传，以 dsh 身份发成文件消息；先发文字再发文件", async () => {
    const h = await createHarness();
    await h.waitOnline();
    const file = join(h.dir, "日本語发音表.docx");
    writeFileSync(file, "fake-docx-content");
    h.sendUserText("ai:default", "帮我把这个文件发给我\"" + file + "\"");
    const call = await h.waitPrompt((p) => p.index === 0);
    const promptText = call.payload.content[0].text;
    expect(promptText).toContain("【发文件】");
    expect(promptText).toContain("present");
    expect(promptText).toContain("绝对路径");

    call.emitPresented([{ path: file, description: "日本語发音表" }]);
    call.respond("给，你把日本語发音表收好");

    await h.waitFor(() => h.sentMedia().length === 1, "文件消息");
    expect(h.replies().map((r) => r.text)).toEqual(["给，你把日本語发音表收好"]);
    expect(h.replies().map((r) => r.chatId)).toEqual(["ai:default"]);
    expect(h.uploads()).toHaveLength(1);
    expect(h.uploads()[0].query.name).toBe("日本語发音表.docx");
    expect(h.uploads()[0].query.mime).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    expect(h.sentMedia()[0]).toMatchObject({
      chatId: "ai:default",
      sender: "dsh",
      mediaId: "media-1",
      kind: "file",
      name: "日本語发音表.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
    const replyAt = h.requests.findIndex((r) => r.path === "/reply");
    const mediaAt = h.requests.findIndex((r) => r.path === "/send-media");
    expect(replyAt).toBeGreaterThanOrEqual(0);
    expect(mediaAt).toBeGreaterThan(replyAt);
    await h.waitFor(() => h.readLog().includes("发文件：日本語发音表.docx"), "发文件日志");
    expect(h.readLog()).toContain("发文件：日本語发音表.docx");
  }, 15000);

  it("present 重复同一个文件只发一次；没有文字也能发文件", async () => {
    const h = await createHarness();
    await h.waitOnline();
    const file = join(h.dir, "report.pdf");
    writeFileSync(file, "%PDF-fake");
    h.sendUserText("ai:default", "把报告发我");
    const call = await h.waitPrompt((p) => p.index === 0);
    call.emitPresented([{ path: file }]);
    call.emitPresented([{ path: file }, { path: file }]);
    call.emitTurnEnd();
    call.resolve({ ok: true });

    await h.waitFor(() => h.sentMedia().length === 1, "文件消息");
    expect(h.sentMedia()).toHaveLength(1);
    expect(h.replies()).toHaveLength(0);
    expect(h.sentMedia()[0]).toMatchObject({
      kind: "file",
      name: "report.pdf",
      sender: "dsh",
      chatId: "ai:default",
    });
    await h.waitFor(() => h.readLog().includes("发文件：report.pdf"), "发文件日志");
    expect(h.readLog()).toContain("发文件：report.pdf");
  }, 15000);
});

describe("e2e：AI 正在干什么（任务条）", () => {
  it("普通文字回复：正在想 → 正在回复 → 发完收起，不残留", async () => {
    const h = await createHarness();
    await h.waitOnline();
    h.sendUserText("ai:default", "你好");
    const call = await h.waitPrompt((p) => p.index === 0);
    await h.waitFor(() => h.taskPosts().some((p) => p.label === "正在想…"), "正在想");
    call.respond("在呢");
    await h.waitFor(() => h.taskPosts().some((p) => p.removed === true), "任务收起");
    expect(h.taskPosts().filter((p) => !p.removed).map((p) => p.label)).toEqual(["正在想…", "正在回复…"]);
    expect(h.taskPosts().find((p) => p.removed === true)).toMatchObject({
      id: expect.any(String),
      chatId: "ai:default",
      removed: true,
    });
    expect(h.replies().map((r) => r.text)).toEqual(["在呢"]);
  }, 15000);

  it("配音：显示正在配音和等待提示，完成后显示配音好了", async () => {
    const h = await createHarness({ voiceTool: true });
    await h.waitOnline();
    h.sendUserText("ai:default", "说句话来听听");
    const call = await h.waitPrompt((p) => p.index === 0);
    call.respond("来啦，听好 [说:主人主人，大肥鱼在这儿呢，今天想聊点什么呀]");
    await h.waitFor(() => h.sentMedia().some((m) => m.kind === "voice"), "语音消息");
    await h.waitFor(() => h.taskPosts().some((p) => p.status === "done"), "配音完成");

    const posts = h.taskPosts().filter((p) => !p.removed);
    expect(posts.map((p) => p.label)).toEqual(["正在想…", "正在回复…", "正在配音…", "配音好了"]);
    const voiceStage = posts.find((p) => p.stage === "voice");
    expect(voiceStage).toMatchObject({ label: "正在配音…", status: "running" });
    expect(voiceStage.note).toContain("10~40");
    expect(voiceStage.note).toMatch(/语音/);
    expect(posts.find((p) => p.status === "done")).toMatchObject({ label: "配音好了", percent: 100 });
    expect(h.sentMedia()[0]).toMatchObject({ kind: "voice", sender: "dsh", chatId: "ai:default" });
  }, 15000);
});

describe("e2e：大肥鱼回复里的链接", () => {
  it("文字-URL-文字整段一条回复，不按空格拆散、不改字", async () => {
    const h = await createHarness();
    await h.waitOnline();
    h.sendUserText("ai:default", "发个链接看看");
    const call = await h.waitPrompt((p) => p.index === 0);
    call.respond("看看这个 https://example.com/a 挺有意思");
    await h.waitFor(() => h.replies().length === 1, "链接回复");
    expect(h.replies()).toHaveLength(1);
    expect(h.replies()[0]).toMatchObject({ chatId: "ai:default", text: "看看这个 https://example.com/a 挺有意思" });
  }, 15000);

  it("markdown 链接也只发一条，URL 保留给主机做卡片", async () => {
    const h = await createHarness();
    await h.waitOnline();
    h.sendUserText("ai:default", "推荐篇文章");
    const call = await h.waitPrompt((p) => p.index === 0);
    call.respond("**推荐** [示例文章](https://example.com/a) 很好");
    await h.waitFor(() => h.replies().length === 1, "markdown 链接回复");
    expect(h.replies()).toHaveLength(1);
    const text = h.replies()[0].text;
    expect(text).toContain("推荐");
    expect(text).toContain("示例文章");
    expect(text).toContain("https://example.com/a");
    expect(text).toContain("很好");
  }, 15000);
});
