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
 * 假鲸聊主机：临时端口 + 临时目录 + 临时日志；记录全部 HTTP 请求，
 * 通过 SSE 推 message / conversations / calendar-chat / translate，mock sessionController 由测试驱动。
 */
async function createHarness(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "whale-v14-e2e-"));
  const logFile = join(dir, "plugin.log");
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
  process.env.WHALE_PLUGIN_LOG_FILE = logFile;
  process.env.APPDATA = dir;
  process.env.LOCALAPPDATA = dir;
  process.env.USERPROFILE = dir;
  process.env.HOME = dir;

  const requests = [];
  const sseResponses = new Set();
  let conversations = options.conversations ?? [
    { id: "ai:default", kind: "ai", title: "大肥鱼" },
    { id: "ai:other", kind: "ai", title: "小助手" },
    { id: "chat", kind: "human", title: "主人" },
  ];
  const persona = options.persona ?? "你是大肥鱼，住在鲸聊里。";
  const calendarGetPayload = options.calendarGet ?? { items: [], undated: [] };
  let calendarDays = options.calendarDays ?? [];
  let calendarSameDayStatus = options.calendarSameDayStatus ?? 200;
  const claimResponse = options.claimResponse ?? { ok: true, claimed: true };
  let translateResultResponse = options.translateResultResponse ?? { ok: true, accepted: true };
  let translateResultStatus = options.translateResultStatus ?? 200;
  let diarySeq = 0;
  let replySeq = 0;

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
        if (req.method === "GET" && url.pathname === "/calendar") {
          const from = url.searchParams.get("from") ?? "";
          const to = url.searchParams.get("to") ?? "";
          if (from === to) {
            if (calendarSameDayStatus !== 200) return send(calendarSameDayStatus, { error: "mock calendar failed" });
            return send(200, { items: [], undated: [], days: calendarDays });
          }
          return send(200, calendarGetPayload);
        }
        if (req.method === "POST" && url.pathname === "/plugin/hello") return send(200, { ok: true });
        if (req.method === "POST" && url.pathname === "/voice-options") return send(200, { ok: true });
        if (req.method === "POST" && url.pathname === "/calendar/claim") return send(200, claimResponse);
        if (req.method === "POST" && url.pathname === "/calendar") {
          return send(200, { ok: true, item: { id: "cal-1", ...body }, created: 1 });
        }
        if (req.method === "POST" && url.pathname === "/diaries") {
          diarySeq += 1;
          return send(200, { ok: true, diary: { id: "diary-" + diarySeq, ...body } });
        }
        if (req.method === "POST" && url.pathname === "/reply") {
          replySeq += 1;
          return send(200, { ok: true, message: { id: "msg-" + replySeq } });
        }
        if (req.method === "POST" && url.pathname === "/upload") {
          return send(200, { id: "media-1", name: url.searchParams.get("name") ?? "file", size: rawBytes.length });
        }
        if (req.method === "POST" && url.pathname === "/send-media") {
          replySeq += 1;
          return send(200, { message: { id: "msg-" + replySeq, ...body } });
        }
        if (req.method === "POST" && url.pathname === "/task") {
          if (body?.removed === true) return send(200, { ok: true, removed: body.id ?? null });
          return send(200, { ok: true, task: { id: body?.id, ...body } });
        }
        if (req.method === "POST" && url.pathname === "/message/delete") return send(200, { ok: true });
        if (req.method === "POST" && url.pathname === "/translate/result") {
          if (translateResultStatus !== 200) return send(translateResultStatus, { error: "mock result failed" });
          return send(200, translateResultResponse);
        }
        return send(404, { error: "not found " + url.pathname });
      } catch (error) {
        send(500, { error: String(error) });
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  // mock DSH：sessionController + session/event；prompt 由测试用 call.respond / reject 驱动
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
    get() {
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
    translateTimeoutMs: 5000,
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
  const pushTranslate = (data) => pushEvent({ type: "translate", data });
  const pushConversations = (next) => {
    conversations = next;
    return pushEvent({ type: "conversations", data: { conversations: next } });
  };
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
  const replies = () => requests.filter((r) => r.method === "POST" && r.path === "/reply").map((r) => r.body);
  const sentMedia = () => requests.filter((r) => r.method === "POST" && r.path === "/send-media").map((r) => r.body);
  const calendarGets = () => requests.filter((r) => r.method === "GET" && r.path === "/calendar").map((r) => r.query);
  const claims = () => requests.filter((r) => r.method === "POST" && r.path === "/calendar/claim").map((r) => r.body);
  const diaryPosts = () => requests.filter((r) => r.method === "POST" && r.path === "/diaries").map((r) => r.body);
  const translateResultRequests = () =>
    requests.filter((r) => r.method === "POST" && r.path === "/translate/result");
  const translateResults = () => translateResultRequests().map((r) => r.body);
  const waitOnline = () => waitFor(() => readLog().includes("客户端已连接"), "插件上线（SSE 已连接）");
  const waitPrompt = (predicate, label = "prompt", timeout = 8000) =>
    waitFor(() => prompts.find(predicate), label, timeout);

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
    pushTranslate,
    pushConversations,
    sendUserText,
    closeSse,
    replies,
    sentMedia,
    calendarGets,
    claims,
    diaryPosts,
    translateResultRequests,
    translateResults,
    waitOnline,
    waitPrompt,
    waitFor,
    close,
    setCalendarDays(next) {
      calendarDays = next;
    },
    setCalendarSameDayStatus(next) {
      calendarSameDayStatus = next;
    },
    setTranslateResult(next) {
      translateResultResponse = next;
    },
    setTranslateResultStatus(next) {
      translateResultStatus = next;
    },
  };
  harnesses.push(harness);
  return harness;
}

const ptext = (call) => call.payload.content[0].text;

describe("e2e 翻译 worker：独立会话 + 队列 + 结果上报 + 不污染聊天", () => {
  it("translate 事件 → 独立翻译会话只带任务文本 → 清理后 POST 结果；聊天 session 不被污染", async () => {
    const h = await createHarness({
      conversations: [
        { id: "ai:default", kind: "ai", title: "大肥鱼", language: "ja", relationship: "朋友", persona: "" },
      ],
    });
    await h.waitOnline();
    const job = {
      jobId: "job-1",
      messageId: "m-1",
      chatId: "ai:default",
      text: "今天天气很好，一起出去玩吧？",
      targetLang: "ja",
      // 真实 host 的 translate 事件固定发 sourceLang: "auto"，结果里要回具体语言码
      sourceLang: "auto",
    };
    h.pushTranslate(job);
    const call = await h.waitPrompt((p) => ptext(p).includes("【翻译任务】"), "翻译 prompt");
    const promptText = ptext(call);
    expect(promptText).toContain("【翻译任务】");
    expect(promptText).toContain("翻译成日语");
    expect(promptText).toContain(job.text);
    expect(promptText).toContain("只输出译文本身");
    expect(promptText).toContain("不要调用任何工具");
    expect(promptText).not.toContain("【写日记】");
    expect(promptText).not.toContain("【关系】");
    expect(promptText).not.toContain("【语言】");
    expect(promptText).not.toContain("主人说：");
    expect(promptText).not.toContain("你是大肥鱼");
    expect(call.payload.mode).toBe("queue");
    // 翻译用独立会话，标题和聊天会话不同；创建翻译时不拉全局人格
    expect(h.createdSessions).toHaveLength(1);
    expect(h.createdSessions[0].opts.title).toBe("鲸聊 · 翻译");
    const translateSession = call.payload.sessionId;
    expect(translateSession).toBe(h.createdSessions[0].sessionId);
    expect(h.requests.filter((r) => r.path === "/persona")).toHaveLength(0);
    expect(h.replies()).toHaveLength(0);
    expect(h.sentMedia()).toHaveLength(0);

    call.respond("译文：「今日はいい天気ですね、一緒に出かけましょう？」");
    await h.waitFor(() => h.translateResults().length === 1, "POST /translate/result");
    expect(h.translateResults()[0]).toEqual({
      jobId: "job-1",
      ok: true,
      text: "今日はいい天気ですね、一緒に出かけましょう？",
      sourceLang: "zh",
    });
    const resultRequest = h.translateResultRequests()[0];
    expect(resultRequest.headers["x-whale-token"]).toBe(h.token);
    await sleep(100);
    // 译文只上报，不发聊天、不发媒体
    expect(h.replies()).toHaveLength(0);
    expect(h.sentMedia()).toHaveLength(0);
    await h.waitFor(() => h.readLog().includes("翻译完成"), "翻译完成日志");

    // 聊天：另建聊天会话；关系/语言正常注入；译文不进聊天 prompt
    h.sendUserText("ai:default", "在吗");
    const chatCall = await h.waitPrompt((p) => ptext(p).includes("主人说：\n在吗"), "聊天 prompt");
    const chatText = ptext(chatCall);
    expect(chatCall.payload.sessionId).not.toBe(translateSession);
    expect(h.createdSessions).toHaveLength(2);
    expect(h.createdSessions[1].opts.title).toBe("鲸聊 · 大肥鱼");
    expect(chatText).toContain("【关系】对话设置里你和对方的关系是「朋友」");
    expect(chatText).toContain("【语言】对方使用语言是日语。");
    expect(chatText).not.toContain("【翻译任务】");
    expect(chatText).not.toContain("今日はいい天気");
    expect(chatText).toContain("主人说：\n在吗");
    chatCall.respond("在的");
    await h.waitFor(() => h.replies().length === 1, "聊天回复");
    expect(h.replies()[0]).toEqual({ chatId: "ai:default", text: "在的" });

    // 第二单复用独立翻译会话（不新建），反向目标中文也照常
    h.pushTranslate({
      jobId: "job-2",
      messageId: "m-2",
      chatId: "ai:default",
      text: "こんにちは",
      targetLang: "zh",
      sourceLang: "auto",
    });
    const call2 = await h.waitPrompt((p) => ptext(p).includes("こんにちは"), "第二次翻译 prompt");
    expect(call2.payload.sessionId).toBe(translateSession);
    expect(ptext(call2)).toContain("翻译成中文");
    expect(ptext(call2)).not.toContain("主人说：");
    expect(h.createdSessions).toHaveLength(2);
    call2.respond("你好");
    await h.waitFor(() => h.translateResults().length === 2, "第二条翻译结果");
    expect(h.translateResults()[1]).toEqual({ jobId: "job-2", ok: true, text: "你好", sourceLang: "ja" });
    expect(h.prompts).toHaveLength(3);
    expect(h.replies().map((r) => r.text)).toEqual(["在的"]);
  }, 25000);

  it("翻译串行且不阻塞聊天：聊天回复先出；第二单等第一单结果上报后才开始；结果都在翻译会话", async () => {
    const h = await createHarness({ config: { translateTimeoutMs: 8000, calendarTurnTimeoutMs: 8000 } });
    await h.waitOnline();
    h.pushTranslate({ jobId: "job-a", messageId: "m-a", chatId: "ai:default", text: "第一句要翻译的话", targetLang: "en", sourceLang: "zh" });
    const callA = await h.waitPrompt((p) => ptext(p).includes("第一句要翻译的话"), "翻译 A");
    h.pushTranslate({ jobId: "job-b", messageId: "m-b", chatId: "ai:default", text: "第二句要翻译的话", targetLang: "ja", sourceLang: "zh" });
    h.sendUserText("ai:default", "在吗");
    const chatCall = await h.waitPrompt((p) => ptext(p).includes("主人说：\n在吗"), "聊天 prompt（不被翻译阻塞）");
    expect(ptext(chatCall)).not.toContain("第一句要翻译的话");
    expect(ptext(chatCall)).not.toContain("【翻译任务】");
    expect(chatCall.payload.sessionId).not.toBe(callA.payload.sessionId);
    expect(callA.settled).toBe(false);
    expect(h.prompts).toHaveLength(2); // 翻译 B 还在排队
    expect(h.translateResults()).toHaveLength(0);

    chatCall.respond("在的");
    await h.waitFor(() => h.replies().some((r) => r.text === "在的"), "聊天回复");
    await sleep(120);
    expect(h.prompts).toHaveLength(2); // 翻译 A 没结束，B 不开始
    expect(h.translateResults()).toHaveLength(0);

    callA.respond("First sentence to translate");
    await h.waitFor(() => h.translateResults().length === 1, "翻译 A 结果");
    const callB = await h.waitPrompt((p) => ptext(p).includes("第二句要翻译的话"), "翻译 B");
    expect(callB.payload.sessionId).toBe(callA.payload.sessionId);
    expect(h.translateResultRequests()[0].at).toBeLessThanOrEqual(callB.at);
    callB.respond("二番目の文");
    await h.waitFor(() => h.translateResults().length === 2, "翻译 B 结果");
    expect(h.translateResults().map((r) => r.jobId)).toEqual(["job-a", "job-b"]);
    await sleep(100);
    expect(h.replies().map((r) => r.text)).toEqual(["在的"]); // 译文没进聊天
  }, 25000);

  it("超时 / 空文本 / 异常 / 空任务都 POST ok:false；取消模型生成并重建翻译会话；缺少 jobId 忽略", async () => {
    const h = await createHarness({ config: { translateTimeoutMs: 300 } });
    await h.waitOnline();

    // 1) 超时：模型一直不返回，约 300ms 后先报 error（不等主机 30 秒）
    h.pushTranslate({ jobId: "job-timeout", messageId: "m-t", chatId: "ai:default", text: "超时测试", targetLang: "ja" });
    const timeoutCall = await h.waitPrompt((p) => ptext(p).includes("超时测试"), "超时翻译");
    await h.waitFor(() => h.translateResults().length === 1, "超时结果", 4000);
    expect(h.translateResults()[0]).toMatchObject({ jobId: "job-timeout", ok: false });
    expect(h.translateResults()[0].error).toContain("超时");
    await h.waitFor(() => h.cancels.length >= 1, "超时取消翻译会话");
    expect(h.cancels[0]).toEqual({ sessionId: timeoutCall.payload.sessionId });
    expect(timeoutCall.aborted).toBe(true);
    await h.waitFor(() => h.readLog().includes("翻译超时"), "超时日志");

    // 2) 空文本：turn/end 但没输出 → ok:false；下一单重建翻译会话
    h.pushTranslate({ jobId: "job-empty", messageId: "m-e", chatId: "ai:default", text: "空测试", targetLang: "ja" });
    const emptyCall = await h.waitPrompt((p) => ptext(p).includes("空测试"), "空翻译");
    expect(emptyCall.payload.sessionId).not.toBe(timeoutCall.payload.sessionId);
    emptyCall.respond("");
    await h.waitFor(() => h.translateResults().length === 2, "空结果");
    expect(h.translateResults()[1]).toMatchObject({ jobId: "job-empty", ok: false });
    expect(h.translateResults()[1].error).toContain("没有返回译文");

    // 3) 只有 Markdown 包装 / 空内容：清理后为空 → ok:false；会话再次重建
    h.pushTranslate({ jobId: "job-marker", messageId: "m-m", chatId: "ai:default", text: "标记测试", targetLang: "ja" });
    const markerCall = await h.waitPrompt((p) => ptext(p).includes("标记测试"), "标记翻译");
    expect(markerCall.payload.sessionId).not.toBe(emptyCall.payload.sessionId);
    markerCall.respond("```\n\n```");
    await h.waitFor(() => h.translateResults().length === 3, "标记结果");
    expect(h.translateResults()[2]).toMatchObject({ jobId: "job-marker", ok: false });
    expect(h.translateResults()[2].error).toContain("译文为空");

    // 4) 模型异常：prompt reject → ok:false
    h.pushTranslate({ jobId: "job-error", messageId: "m-err", chatId: "ai:default", text: "异常测试", targetLang: "ja" });
    const errorCall = await h.waitPrompt((p) => ptext(p).includes("异常测试"), "异常翻译");
    expect(errorCall.payload.sessionId).not.toBe(markerCall.payload.sessionId);
    errorCall.reject(new Error("mock 模型挂了"));
    await h.waitFor(() => h.translateResults().length === 4, "异常结果");
    expect(h.translateResults()[3]).toMatchObject({ jobId: "job-error", ok: false });
    expect(h.translateResults()[3].error).toContain("mock 模型挂了");

    // 5) 任务本身没有文本：不调模型，直接 ok:false
    h.pushTranslate({ jobId: "job-blank", messageId: "m-b", chatId: "ai:default", text: "   ", targetLang: "ja" });
    await h.waitFor(() => h.translateResults().length === 5, "空任务结果");
    expect(h.translateResults()[4]).toMatchObject({ jobId: "job-blank", ok: false });
    expect(h.translateResults()[4].error).toContain("缺少");

    // 6) 没有 jobId：安全忽略，不回结果
    h.pushTranslate({ messageId: "m-x", chatId: "ai:default", text: "no job", targetLang: "ja" });
    await h.waitFor(() => h.readLog().includes("缺少 jobId"), "缺少 jobId 日志");
    await sleep(150);
    expect(h.translateResults()).toHaveLength(5);

    // 整个流程只有翻译 prompt：没有聊天消息、没有回复、没发媒体
    await sleep(100);
    expect(h.replies()).toHaveLength(0);
    expect(h.sentMedia()).toHaveLength(0);
    expect(h.prompts.every((p) => ptext(p).includes("【翻译任务】"))).toBe(true);
    expect(h.prompts).toHaveLength(4);
  }, 25000);

  it("插件离线：丢弃排队翻译、取消进行中的翻译，不发结果（留给主机超时收尾）", async () => {
    const h = await createHarness({ config: { translateTimeoutMs: 8000 } });
    await h.waitOnline();
    h.pushTranslate({ jobId: "job-off-1", messageId: "m-o1", chatId: "ai:default", text: "离线前的第一句", targetLang: "en" });
    const call1 = await h.waitPrompt((p) => ptext(p).includes("离线前的第一句"), "离线前翻译");
    h.pushTranslate({ jobId: "job-off-2", messageId: "m-o2", chatId: "ai:default", text: "离线前的第二句", targetLang: "en" });
    h.closeSse();
    await h.waitFor(() => h.readLog().includes("客户端已关闭"), "插件离线");
    await h.waitFor(() => call1.aborted === true, "取消进行中的翻译");
    await sleep(250);
    expect(h.translateResults()).toHaveLength(0);
    expect(h.prompts).toHaveLength(1);
    expect(h.cancels.some((c) => c.sessionId === call1.payload.sessionId)).toBe(true);
    await h.waitFor(() => h.readLog().includes("翻译已取消"), "翻译取消日志");
  }, 20000);

  it("结果上报失败 / accepted:false：不重试、不阻塞后面的翻译任务", async () => {
    const h = await createHarness({ translateResultStatus: 500 });
    await h.waitOnline();
    h.pushTranslate({ jobId: "job-fail-1", messageId: "m-f1", chatId: "ai:default", text: "第一条结果会失败", targetLang: "en" });
    const call1 = await h.waitPrompt((p) => ptext(p).includes("第一条结果会失败"), "第一条翻译");
    h.pushTranslate({ jobId: "job-fail-2", messageId: "m-f2", chatId: "ai:default", text: "第二条照常翻译", targetLang: "en" });
    call1.respond("first");
    await h.waitFor(() => h.translateResults().length === 1, "第一条结果尝试上报");
    // 第二条：host 正常 200 但 accepted:false（过期 / 未知 job）→ 安全忽略，继续后面的任务
    h.setTranslateResultStatus(200);
    h.setTranslateResult({ ok: true, accepted: false });
    const call2 = await h.waitPrompt((p) => ptext(p).includes("第二条照常翻译"), "第二条翻译");
    expect(call2.payload.sessionId).toBe(call1.payload.sessionId);
    call2.respond("second");
    await h.waitFor(() => h.translateResults().length === 2, "两条结果都尝试上报");
    await h.waitFor(() => h.readLog().includes("上报翻译结果失败"), "上报失败日志");
    await h.waitFor(() => h.readLog().includes("未被接受"), "accepted:false 日志");
    await sleep(120);
    expect(h.translateResults().length).toBe(2);
    expect(h.replies()).toHaveLength(0);
  }, 20000);

  it("聊天回复还没结束时，translate 事件不被聊天处理阻塞（SSE 读取不被长 turn 卡住）", async () => {
    const h = await createHarness({ config: { translateTimeoutMs: 8000 } });
    await h.waitOnline();
    h.sendUserText("ai:default", "在吗");
    const chatCall = await h.waitPrompt((p) => ptext(p).includes("主人说：\n在吗"), "聊天 prompt");
    expect(chatCall.settled).toBe(false);
    // 聊天 turn 还挂着（真实场景里可能在等模型 / 配音 / 画图），此时翻译任务必须能立刻开始
    h.pushTranslate({ jobId: "job-while-chat", messageId: "m-while", chatId: "ai:default", text: "聊天进行中要翻译的话", targetLang: "en", sourceLang: "zh" });
    const trCall = await h.waitPrompt((p) => ptext(p).includes("聊天进行中要翻译的话"), "聊天未结束时的翻译 prompt");
    expect(trCall.payload.sessionId).not.toBe(chatCall.payload.sessionId);
    expect(chatCall.settled).toBe(false);
    trCall.respond("Translate while chatting");
    await h.waitFor(() => h.translateResults().length === 1, "翻译结果");
    expect(h.translateResults()[0]).toMatchObject({ jobId: "job-while-chat", ok: true, text: "Translate while chatting" });
    expect(h.replies()).toHaveLength(0);
    // 聊天最后照常回复，不被翻译干扰
    chatCall.respond("在的");
    await h.waitFor(() => h.replies().some((r) => r.text === "在的"), "聊天回复");
    expect(h.replies().map((r) => r.text)).toEqual(["在的"]);
  }, 20000);
});

describe("e2e 对话人格 / 关系 / 语言：新建、变更重建、不重建", () => {
  it("本对话人格优先；改人格（含改回跟随全局）下一条重建并取消旧会话；语言/关系变化不重建；不删聊天记录", async () => {
    const h = await createHarness({
      persona: "全局人格：你是大肥鱼，住在鲸聊里。",
      conversations: [
        { id: "ai:default", kind: "ai", title: "大肥鱼", persona: "", language: "zh", relationship: "" },
        { id: "ai:other", kind: "ai", title: "小助手", persona: "小助手人格：说话简短。", language: "en", relationship: "同事" },
      ],
    });
    await h.waitOnline();

    // 小助手：本对话人格优先于全局，直接建会话、不拉 /persona；关系/语言注入
    h.sendUserText("ai:other", "在吗");
    const p0 = await h.waitPrompt((p) => ptext(p).includes("主人说：\n在吗"), "小助手 prompt");
    expect(h.createdSessions).toHaveLength(1);
    expect(p0.payload.sessionId).toBe("sess-1");
    expect(ptext(p0).startsWith("小助手人格：说话简短。")).toBe(true);
    expect(ptext(p0)).not.toContain("全局人格");
    expect(ptext(p0)).toContain("【关系】对话设置里你和对方的关系是「同事」。按这个关系自然相处；人格里若有更具体写法，以更具体的为准。");
    expect(ptext(p0)).toContain("【语言】对方使用语言是英语。请始终用自然的英语回复主人；翻译由系统单独显示。");
    expect(h.requests.filter((r) => r.path === "/persona")).toHaveLength(0);
    p0.respond("在");
    await h.waitFor(() => h.replies().length === 1, "小助手回复");

    // 默认会话：本对话人格为空 → 全局人格；zh/空关系不注入
    h.sendUserText("ai:default", "你好呀");
    const p1 = await h.waitPrompt((p) => ptext(p).includes("主人说：\n你好呀"), "默认会话 prompt");
    expect(p1.payload.sessionId).toBe("sess-2");
    expect(ptext(p1).startsWith("全局人格：你是大肥鱼，住在鲸聊里。")).toBe(true);
    expect(ptext(p1)).not.toContain("【关系】");
    expect(ptext(p1)).not.toContain("【语言】");
    p1.respond("你好");
    await h.waitFor(() => h.replies().length === 2, "默认会话回复");

    // 改本对话人格：下一条取消旧 session 并重建；不删任何聊天记录
    const other = { id: "ai:other", kind: "ai", title: "小助手", persona: "小助手人格：说话简短。", language: "en", relationship: "同事" };
    const base = { id: "ai:default", kind: "ai", title: "大肥鱼", persona: "", language: "zh", relationship: "" };
    h.pushConversations([{ ...base, persona: "本对话人格：你是小猫，说话软软的。" }, other]);
    h.sendUserText("ai:default", "还记得我吗");
    const p2 = await h.waitPrompt((p) => ptext(p).includes("主人说：\n还记得我吗"), "重建后 prompt");
    expect(p2.payload.sessionId).toBe("sess-3");
    expect(h.cancels[0]).toEqual({ sessionId: "sess-2" });
    expect(ptext(p2).startsWith("本对话人格：你是小猫，说话软软的。")).toBe(true);
    expect(ptext(p2)).not.toContain("全局人格");
    expect(h.readLog()).toContain("本对话人格已变化，重建会话");
    p2.respond("记得");
    await h.waitFor(() => h.replies().length === 3, "重建后回复");

    // 改回跟随全局 + 语言/关系变化：重建并注入关系/语言
    h.pushConversations([{ ...base, persona: "", language: "ja", relationship: "恋人" }, other]);
    h.sendUserText("ai:default", "早上好");
    const p3 = await h.waitPrompt((p) => ptext(p).includes("主人说：\n早上好"), "改回全局 prompt");
    expect(p3.payload.sessionId).toBe("sess-4");
    expect(h.cancels[1]).toEqual({ sessionId: "sess-3" });
    expect(ptext(p3).startsWith("全局人格：你是大肥鱼，住在鲸聊里。")).toBe(true);
    expect(ptext(p3)).toContain("【关系】对话设置里你和对方的关系是「恋人」。");
    expect(ptext(p3)).toContain("【语言】对方使用语言是日语。");
    p3.respond("早");
    await h.waitFor(() => h.replies().length === 4, "改回全局后回复");

    // 只改语言/关系（人格仍为空）：不重建，下一句直接生效
    h.pushConversations([{ ...base, persona: "", language: "en", relationship: "朋友" }, other]);
    h.sendUserText("ai:default", "hello");
    const p4 = await h.waitPrompt((p) => ptext(p).includes("主人说：\nhello"), "只改语言关系 prompt");
    expect(p4.payload.sessionId).toBe("sess-4");
    expect(h.cancels).toHaveLength(2);
    expect(h.createdSessions).toHaveLength(4);
    expect(ptext(p4)).toContain("【关系】对话设置里你和对方的关系是「朋友」。");
    expect(ptext(p4)).toContain("【语言】对方使用语言是英语。");
    expect(ptext(p4)).not.toContain("恋人");
    p4.respond("hi");
    await h.waitFor(() => h.replies().length === 5, "语言/关系更新后回复");

    // 不删聊天记录 / 不做撤回（recallRate=0）
    expect(h.requests.filter((r) => r.method === "DELETE" || r.path === "/message/delete")).toHaveLength(0);
  }, 30000);
});

describe("e2e 节日 / 节气上下文（普通聊天）", () => {
  it("从 /calendar?from=today&to=today 的 days 读节日并注入；按天缓存；没有节日不注入", async () => {
    const today = localDate(new Date());
    const h = await createHarness({
      calendarDays: [{ date: today, festivals: [{ name: "冬至", kind: "solarTerm" }] }],
    });
    await h.waitOnline();
    h.sendUserText("ai:default", "在吗");
    const p0 = await h.waitPrompt((p) => ptext(p).includes("主人说：\n在吗"), "节日 prompt");
    expect(ptext(p0)).toContain("【今天】今天是冬至。如果合适可以自然提一句或送个祝福，不要生硬，也不要每轮重复。");
    p0.respond("在的");
    await h.waitFor(() => h.replies().length === 1, "第一条回复");

    h.sendUserText("ai:default", "吃了吗");
    const p1 = await h.waitPrompt((p) => ptext(p).includes("主人说：\n吃了吗"), "第二条节日 prompt");
    expect(ptext(p1)).toContain("【今天】今天是冬至。");
    p1.respond("吃饺子");
    await h.waitFor(() => h.replies().length === 2, "第二条回复");
    const sameDay = h.calendarGets().filter((q) => q.from === today && q.to === today);
    expect(sameDay).toHaveLength(1);
    expect(h.calendarGets().every((q) => q.from === today && q.to === today)).toBe(true); // 普通聊天不拉 7 天清单
  }, 20000);

  it("上游失败静默：照常聊天、不注入节日；失败不缓存，下一轮再试", async () => {
    const today = localDate(new Date());
    const h = await createHarness({ calendarSameDayStatus: 500 });
    await h.waitOnline();
    h.sendUserText("ai:default", "在吗");
    const p0 = await h.waitPrompt((p) => ptext(p).includes("主人说：\n在吗"), "失败时 prompt");
    expect(ptext(p0)).not.toContain("【今天】");
    p0.respond("在的");
    await h.waitFor(() => h.replies().length === 1, "失败时照常回复");
    h.sendUserText("ai:default", "再试一次");
    const p1 = await h.waitPrompt((p) => ptext(p).includes("主人说：\n再试一次"), "第二轮 prompt");
    expect(ptext(p1)).not.toContain("【今天】");
    p1.respond("好");
    await h.waitFor(() => h.replies().length === 2, "第二轮回复");
    expect(h.calendarGets().filter((q) => q.from === today && q.to === today)).toHaveLength(2);
    expect(h.calendarGets().every((q) => q.to === today)).toBe(true);
    expect(h.replies().map((r) => r.text)).toEqual(["在的", "好"]);
  }, 20000);
});

describe("e2e 到点 / 早报：人格基准、关系语言、节日", () => {
  it("新会话用本对话人格；带关系/语言；支持 items+festivals 与纯节日；之后聊天复用同一会话", async () => {
    const today = localDate(new Date());
    const h = await createHarness({
      persona: "全局人格不该出现。",
      conversations: [
        {
          id: "ai:default",
          kind: "ai",
          title: "大肥鱼",
          persona: "本对话人格：你是小猫，爱晒太阳。",
          language: "ja",
          relationship: "搭档",
        },
      ],
    });
    await h.waitOnline();
    h.pushCalendarChat({
      batchId: "b-combo",
      kind: "morning",
      chatId: "ai:default",
      date: today,
      items: [{ id: "m-1", kind: "event", title: "开会", note: "", date: today, startTime: "14:00", endTime: "15:00", done: false }],
      festivals: ["冬至", "圣诞节"],
      fixedText: "☀️ 今天有 1 件事：\n· 14:00-15:00 开会（日程）\n今天是冬至、圣诞节，愿你今天过得开心。",
    });
    const p0 = await h.waitPrompt((p) => ptext(p).includes("【早报】"), "组合早报 prompt");
    const text0 = ptext(p0);
    expect(h.createdSessions).toHaveLength(1);
    expect(h.createdSessions[0].opts.title).toBe("鲸聊 · 大肥鱼");
    expect(text0.startsWith("本对话人格：你是小猫，爱晒太阳。")).toBe(true);
    expect(text0).not.toContain("全局人格不该出现");
    expect(text0).toContain("【关系】对话设置里你和对方的关系是「搭档」。按这个关系自然相处；人格里若有更具体写法，以更具体的为准。");
    expect(text0).toContain("【语言】对方使用语言是日语。请始终用自然的日语回复主人；翻译由系统单独显示。");
    expect(text0).toContain("【节日】今天是冬至、圣诞节。");
    expect(text0).toContain("1~3 句");
    expect(text0).toContain("节日/节气祝福");
    expect(text0).toContain("- [日程] 开会｜" + today + " 14:00-15:00");
    expect(h.claims()[0]).toEqual({ batchId: "b-combo" });
    p0.respond("早上好呀，今天下午两点开会，冬至和圣诞快乐");
    await h.waitFor(() => h.replies().length === 1, "早报回复");
    expect(h.replies()[0].chatId).toBe("ai:default");
    expect(h.replies()[0].text).toContain("早上好呀");

    // 普通聊天复用同一个会话：不重复拼人格，但关系/语言每轮都在
    h.sendUserText("ai:default", "早安");
    const p1 = await h.waitPrompt((p) => ptext(p).includes("主人说：\n早安"), "早报后聊天 prompt");
    expect(p1.payload.sessionId).toBe(p0.payload.sessionId);
    expect(h.createdSessions).toHaveLength(1);
    expect(ptext(p1)).not.toContain("本对话人格：你是小猫");
    expect(ptext(p1)).toContain("【关系】对话设置里你和对方的关系是「搭档」。");
    expect(ptext(p1)).toContain("【语言】对方使用语言是日语。");
    p1.respond("早呀");
    await h.waitFor(() => h.replies().length === 2, "聊天回复");

    // 纯节日早报（items 空、festivals 非空）：可以生成；不列空清单、不编日程；关系/语言仍带
    h.pushCalendarChat({
      batchId: "b-fest-only",
      kind: "morning",
      chatId: "ai:default",
      date: today,
      items: [],
      festivals: ["冬至"],
      fixedText: "今天是冬至，愿你今天过得开心。",
    });
    const p2 = await h.waitPrompt((p) => ptext(p).includes("【早报】") && ptext(p).includes("1~2 句"), "纯节日早报 prompt");
    const text2 = ptext(p2);
    expect(p2.payload.sessionId).toBe(p0.payload.sessionId);
    expect(text2).toContain("【节日】今天是冬至。");
    expect(text2).toContain("1~2 句节日/节气祝福");
    expect(text2).toContain("不要编造或提及日程安排");
    expect(text2).not.toContain("清单：");
    expect(text2).not.toContain("（空）");
    expect(text2).toContain("【关系】");
    expect(text2).toContain("【语言】");
    p2.respond("今天冬至，记得吃饺子呀");
    await h.waitFor(() => h.replies().length === 3, "纯节日早报回复");
    expect(h.replies()[2]).toEqual({ chatId: "ai:default", text: "今天冬至，记得吃饺子呀" });
    expect(h.claims().map((c) => c.batchId)).toEqual(["b-combo", "b-fest-only"]);
    // 早报用事件里的 festivals，不去拉 /calendar；只有聊天触发过一次当天节日查询
    expect(h.calendarGets().every((q) => q.from === today && q.to === today)).toBe(true);
    expect(h.calendarGets()).toHaveLength(1);
  }, 30000);

  it("早报只有节日、AI 超时：回退 host 给的纯节日固定文案", async () => {
    const today = localDate(new Date());
    const h = await createHarness({ config: { calendarTurnTimeoutMs: 250 } });
    await h.waitOnline();
    const fixed = "今天是冬至，愿你今天过得开心。";
    h.pushCalendarChat({
      batchId: "b-fest-fallback",
      kind: "morning",
      chatId: "ai:default",
      date: today,
      items: [],
      festivals: ["冬至"],
      fixedText: fixed,
    });
    await h.waitPrompt((p) => ptext(p).includes("【早报】") && ptext(p).includes("1~2 句"), "纯节日早报 prompt");
    await h.waitFor(() => h.replies().some((r) => r.text === fixed), "纯节日超时回退固定文案", 5000);
    expect(h.replies()).toEqual([{ chatId: "ai:default", text: fixed }]);
    await h.waitFor(() => h.readLog().includes("AI 失败回退固定文案"), "回退固定文案日志");
  }, 20000);

  it("到点/早报也按本对话人格变化重建会话：取消旧 session，新会话带新人格与关系/语言", async () => {
    const today = localDate(new Date());
    const h = await createHarness({
      persona: "全局人格不该出现。",
      conversations: [
        { id: "ai:default", kind: "ai", title: "大肥鱼", persona: "本对话人格：你是小猫。", language: "ja", relationship: "搭档" },
      ],
    });
    await h.waitOnline();
    const due = (batchId, title) => ({
      batchId,
      kind: "due",
      chatId: "ai:default",
      items: [{ id: "d-" + batchId, kind: "reminder", title, note: "", date: today, startTime: "21:00", done: false }],
      fixedText: "⏰ 提醒：" + title,
    });
    h.pushCalendarChat(due("b-persona-1", "吃药"));
    const p0 = await h.waitPrompt((p) => ptext(p).includes("【自动提醒】"), "第一次到点 prompt");
    expect(p0.payload.sessionId).toBe("sess-1");
    expect(ptext(p0).startsWith("本对话人格：你是小猫。")).toBe(true);
    expect(ptext(p0)).toContain("【关系】对话设置里你和对方的关系是「搭档」。");
    expect(ptext(p0)).toContain("【语言】对方使用语言是日语。");
    p0.respond("该吃药啦");
    await h.waitFor(() => h.replies().length === 1, "第一次到点回复");

    h.pushConversations([
      { id: "ai:default", kind: "ai", title: "大肥鱼", persona: "本对话人格：你是新小猫。", language: "en", relationship: "朋友" },
    ]);
    h.pushCalendarChat(due("b-persona-2", "喝水"));
    const p1 = await h.waitPrompt((p) => ptext(p).includes("【自动提醒】") && ptext(p).includes("喝水"), "第二次到点 prompt");
    expect(p1.payload.sessionId).toBe("sess-2");
    expect(h.cancels[0]).toEqual({ sessionId: "sess-1" });
    expect(h.readLog()).toContain("本对话人格已变化，重建会话");
    expect(ptext(p1).startsWith("本对话人格：你是新小猫。")).toBe(true);
    expect(ptext(p1)).not.toContain("本对话人格：你是小猫。");
    expect(ptext(p1)).toContain("【关系】对话设置里你和对方的关系是「朋友」。");
    expect(ptext(p1)).toContain("【语言】对方使用语言是英语。");
    expect(ptext(p1)).not.toContain("日语");
    p1.respond("记得喝水");
    await h.waitFor(() => h.replies().length === 2, "第二次到点回复");
  }, 25000);
});

describe("e2e 日记：新建会话也用本对话人格，不带关系/语言", () => {
  it("日记新会话优先本对话人格；不带关系/语言/节日提示；落库照常", async () => {
    const h = await createHarness({
      persona: "全局人格不该出现。",
      conversations: [
        { id: "ai:default", kind: "ai", title: "大肥鱼", persona: "本对话人格：你是小猫，爱晒太阳。", language: "ja", relationship: "搭档" },
      ],
      config: { diaryHour: 0, diaryMinute: 0, diaryCatchUpDelayMs: 30 },
    });
    await h.waitOnline();
    const call = await h.waitPrompt((p) => ptext(p).includes("【自动写日记】"), "日记 prompt");
    const text = ptext(call);
    expect(h.createdSessions).toHaveLength(1);
    expect(h.createdSessions[0].opts.title).toBe("鲸聊 · 大肥鱼");
    expect(text.startsWith("本对话人格：你是小猫，爱晒太阳。")).toBe(true);
    expect(text).not.toContain("全局人格不该出现");
    expect(text).not.toContain("【关系】");
    expect(text).not.toContain("【语言】");
    expect(text).not.toContain("【今天】");
    expect(h.requests.filter((r) => r.path === "/persona")).toHaveLength(0);
    expect(h.calendarGets()).toHaveLength(0);
    call.respond("[心情:开心]\n今天和主人聊得很开心。");
    await h.waitFor(() => h.diaryPosts().length === 1, "日记落库");
    expect(h.diaryPosts()[0]).toMatchObject({ date: localDate(new Date()), author: "dsh" });
    expect(h.diaryPosts()[0].text).toContain("今天和主人聊得很开心");
    expect(h.replies()).toHaveLength(0);
  }, 25000);
});
