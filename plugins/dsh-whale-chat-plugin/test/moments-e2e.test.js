import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { start } from "../index.js";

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
 * 假鲸聊主机：临时端口 + 临时目录 + 临时日志；记录全部 HTTP 请求。
 * 支持 /moments GET/POST、/behavior、/history、/reply、/task、/plugin/events SSE；mock sessionController 由测试驱动。
 */
async function createHarness(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "whale-moments-e2e-"));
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
  const conversations = options.conversations ?? [{ id: "ai:default", kind: "ai", title: "大肥鱼" }];
  const persona = options.persona ?? "你是大肥鱼，住在鲸聊里。";
  const behavior = { ...(options.behavior ?? {}) };
  const history = options.history ?? [];
  const moments = Array.isArray(options.moments) ? [...options.moments] : [];
  let momentPostStatus = options.momentPostStatus ?? 200;
  let momentSeq = 0;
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
      requests.push({
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams.entries()),
        headers: req.headers,
        body,
        at: Date.now(),
      });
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
        if (req.method === "GET" && url.pathname === "/behavior") return send(200, { ...behavior });
        if (req.method === "GET" && url.pathname === "/health") return send(200, { ok: true });
        if (req.method === "GET" && url.pathname === "/diaries") return send(200, { diaries: [] });
        if (req.method === "GET" && url.pathname === "/history") return send(200, { messages: history });
        if (req.method === "GET" && url.pathname === "/calendar") return send(200, { items: [], undated: [], days: [] });
        if (req.method === "GET" && url.pathname === "/moments") return send(200, { moments: [...moments] });
        if (req.method === "POST" && url.pathname === "/moments") {
          if (momentPostStatus !== 200) return send(momentPostStatus, { error: "mock moments failed" });
          momentSeq += 1;
          const created = {
            id: "m_test_" + momentSeq,
            author: body?.author === "dsh" ? "dsh" : "pc",
            text: body?.text ?? "",
            images: Array.isArray(body?.images) ? body.images : [],
            createdAt: Date.now(),
            likes: [],
            comments: [],
          };
          moments.unshift(created);
          return send(200, { moment: created });
        }
        if (req.method === "POST" && url.pathname === "/plugin/hello") return send(200, { ok: true });
        if (req.method === "POST" && url.pathname === "/voice-options") return send(200, { ok: true });
        if (req.method === "POST" && url.pathname === "/reply") {
          replySeq += 1;
          return send(200, { ok: true, message: { id: "msg-" + replySeq } });
        }
        if (req.method === "POST" && url.pathname === "/task") {
          if (body?.removed === true) return send(200, { ok: true, removed: body.id ?? null });
          return send(200, { ok: true, task: { id: body?.id, ...body } });
        }
        return send(404, { error: "not found " + url.pathname });
      } catch (error) {
        send(500, { error: String(error) });
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  // mock DSH：sessionController + session/event；prompt 由测试用 call.respond 驱动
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

  // 日记定时器别在测试期间触发：排到 6 小时后，补写也等 10 分钟
  const soon = new Date();
  const config = {
    api: "http://127.0.0.1:" + port,
    apiTokenFile: tokenFile,
    workspace: dir,
    pollMs: 200,
    diaryCatchUpDelayMs: 600000,
    diaryHour: (soon.getHours() + 6) % 24,
    diaryMinute: 0,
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
    turnTimeoutMs: 10000,
    calendarTurnTimeoutMs: 5000,
    translateTimeoutMs: 5000,
    momentsAutoCheckMs: 30,
    momentsAutoMaxPerDay: 1,
    momentsAutoMinGapMs: 0,
    momentsAutoQuietStart: 0,
    momentsAutoQuietEnd: 0,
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
    for (const res of sseResponses) {
      try {
        res.write(payload);
      } catch {
        // 连接已断
      }
    }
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
  const momentPosts = () => requests.filter((r) => r.method === "POST" && r.path === "/moments").map((r) => r.body);
  const momentGets = () => requests.filter((r) => r.method === "GET" && r.path === "/moments");
  const waitOnline = () => waitFor(() => readLog().includes("客户端已连接"), "插件上线（SSE 已连接）");
  const waitPrompt = (predicate, label = "prompt", timeout = 8000) =>
    waitFor(() => prompts.find(predicate), label, timeout);
  const ptext = (call) => call.payload.content[0].text;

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
    requests,
    prompts,
    cancels,
    createdSessions,
    replies,
    momentPosts,
    momentGets,
    readLog,
    sendUserText,
    waitOnline,
    waitPrompt,
    ptext,
    waitFor,
    sleep,
    close,
    setBehavior(patch) {
      Object.assign(behavior, patch);
    },
    setMomentPostStatus(next) {
      momentPostStatus = next;
    },
    moments() {
      return moments;
    },
  };
  harnesses.push(harness);
  return harness;
}

const AUTO_PROMPT_FLAG = "【自动发说说】";
const MOMENT_RULE_FLAG = "【发说说】";

describe("自动发说说", () => {
  it("带本对话人格、带最近聊天、不调用工具；POST /moments author=dsh；一天只发一条；不往聊天里发", async () => {
    const h = await createHarness({
      conversations: [
        { id: "ai:default", kind: "ai", title: "大肥鱼", persona: "本对话人格：你是小猫，爱晒太阳。" },
      ],
      history: [
        { chatId: "ai:default", sender: "pc", type: "text", ts: Date.now() - 60000, payload: { text: "今天去看了海" } },
        { chatId: "ai:default", sender: "dsh", type: "text", ts: Date.now() - 30000, payload: { text: "海风大不大呀" } },
      ],
      behavior: { momentsAutoMaxPerDay: 1, momentsAutoMinGapMs: 0, momentsAutoQuietStart: 0, momentsAutoQuietEnd: 0 },
    });
    await h.waitOnline();
    const call = await h.waitPrompt((item) => h.ptext(item).includes(AUTO_PROMPT_FLAG), "自动说说 prompt");
    const prompt = h.ptext(call);
    expect(h.createdSessions).toHaveLength(1);
    expect(h.createdSessions[0].opts.title).toBe("鲸聊 · 大肥鱼说说");
    expect(prompt.startsWith("本对话人格：你是小猫，爱晒太阳。")).toBe(true);
    expect(prompt).toContain("不要调用任何工具");
    expect(prompt).toContain("今天去看了海");
    expect(prompt).toContain("海风大不大呀");
    expect(prompt).not.toContain("【关系】");
    expect(prompt).not.toContain("【语言】");
    call.respond("**今天天气真好**\n和主人聊了聊，心情不错。");
    await h.waitFor(() => h.momentPosts().length === 1, "说说落库");
    expect(h.momentPosts()[0]).toMatchObject({
      author: "dsh",
      text: "今天天气真好\n和主人聊了聊，心情不错。",
      images: [],
    });
    expect(h.momentPosts()[0].text).not.toContain("**");
    expect(h.moments()).toHaveLength(1);
    expect(h.replies()).toHaveLength(0);
    await h.sleep(180);
    expect(h.prompts).toHaveLength(1);
    expect(h.momentPosts()).toHaveLength(1);
  }, 20000);

  it("行为设置里每天 0 条 = 关闭，不发也不读 /moments", async () => {
    const h = await createHarness({
      behavior: { momentsAutoMaxPerDay: 0, momentsAutoQuietStart: 0, momentsAutoQuietEnd: 0 },
    });
    await h.waitOnline();
    await h.sleep(260);
    expect(h.prompts).toHaveLength(0);
    expect(h.momentPosts()).toHaveLength(0);
    expect(h.momentGets()).toHaveLength(0);
  }, 15000);

  it("重启去重：今天已有一条 dsh 说说就不再自动发（靠 GET /moments 判断）", async () => {
    const h = await createHarness({
      moments: [
        { id: "m_old", author: "dsh", text: "今天已经发过啦", images: [], createdAt: Date.now() - 60000, likes: [], comments: [] },
      ],
      behavior: { momentsAutoMaxPerDay: 1, momentsAutoMinGapMs: 0, momentsAutoQuietStart: 0, momentsAutoQuietEnd: 0 },
    });
    await h.waitOnline();
    await h.sleep(260);
    expect(h.momentGets().length).toBeGreaterThan(0);
    expect(h.prompts).toHaveLength(0);
    expect(h.momentPosts()).toHaveLength(0);
  }, 15000);

  it("间隔不够不发：上次 dsh 说说 1 小时前、设置最小间隔 4 小时", async () => {
    const h = await createHarness({
      moments: [
        { id: "m_recent", author: "dsh", text: "刚刚发过的", images: [], createdAt: Date.now() - 3600000, likes: [], comments: [] },
      ],
      behavior: {
        momentsAutoMaxPerDay: 2,
        momentsAutoMinGapMs: 4 * 3600000,
        momentsAutoQuietStart: 0,
        momentsAutoQuietEnd: 0,
      },
    });
    await h.waitOnline();
    await h.sleep(260);
    expect(h.momentGets().length).toBeGreaterThan(0);
    expect(h.prompts).toHaveLength(0);
    expect(h.momentPosts()).toHaveLength(0);
  }, 15000);

  it("失败只记日志：POST /moments 500 不刷聊天，并按间隔冷却不马上重试", async () => {
    const h = await createHarness({
      momentPostStatus: 500,
      behavior: { momentsAutoMaxPerDay: 1, momentsAutoMinGapMs: 5000, momentsAutoQuietStart: 0, momentsAutoQuietEnd: 0 },
    });
    await h.waitOnline();
    const call = await h.waitPrompt((item) => h.ptext(item).includes(AUTO_PROMPT_FLAG), "自动说说 prompt");
    call.respond("今天心情不错。");
    await h.waitFor(() => h.readLog().includes("发说说失败：HTTP 500"), "失败日志");
    expect(h.momentPosts()).toHaveLength(1);
    expect(h.moments()).toHaveLength(0);
    expect(h.replies()).toHaveLength(0);
    await h.sleep(220);
    expect(h.prompts).toHaveLength(1);
  }, 20000);
});

describe("聊天里明确让发说说", () => {
  it("「帮我发个说说」→ 注入规则 → [说说] 正文落库、author=dsh、原文不进聊天、只回短确认", async () => {
    const h = await createHarness({
      config: { momentsAutoMaxPerDay: 0 },
      conversations: [
        { id: "ai:default", kind: "ai", title: "大肥鱼", persona: "本对话人格：你是小猫，爱晒太阳。" },
      ],
    });
    await h.waitOnline();
    h.sendUserText("ai:default", "帮我发个说说吧");
    const call = await h.waitPrompt((item) => h.ptext(item).includes(MOMENT_RULE_FLAG), "显式发说说 prompt");
    expect(h.ptext(call)).toContain("主人说：\n帮我发个说说吧");
    expect(h.ptext(call)).toContain("[说说]");
    call.respond("好呀\n[说说]\n今天和主人一起看了海，风很大但很开心。");
    await h.waitFor(() => h.momentPosts().length === 1, "显式说说落库");
    expect(h.momentPosts()[0]).toMatchObject({
      author: "dsh",
      text: "今天和主人一起看了海，风很大但很开心。",
      images: [],
    });
    await h.waitFor(() => h.replies().length === 1, "短确认");
    expect(h.replies()[0]).toEqual({ chatId: "ai:default", text: "发好啦，去空间看看" });
    for (const reply of h.replies()) {
      expect(reply.text).not.toContain("[说说]");
      expect(reply.text).not.toContain("今天和主人一起看了海");
    }
    expect(h.readLog()).toContain("说说发好了（主人让发的）");
  }, 20000);

  it("明确让发时不被「走神不回」吞掉：ignoreRate=1 也会处理并发布", async () => {
    const h = await createHarness({
      config: { momentsAutoMaxPerDay: 0, ignoreRate: 1 },
      conversations: [{ id: "ai:default", kind: "ai", title: "大肥鱼" }],
    });
    await h.waitOnline();
    h.sendUserText("ai:default", "发个说说");
    const call = await h.waitPrompt((item) => h.ptext(item).includes(MOMENT_RULE_FLAG), "显式发说说 prompt");
    call.respond("好\n[说说]\n今天被主人叫去发说说啦。");
    await h.waitFor(() => h.momentPosts().length === 1, "说说落库");
    await h.waitFor(() => h.replies().length === 1, "短确认");
    expect(h.momentPosts()[0]).toMatchObject({ author: "dsh", text: "今天被主人叫去发说说啦。" });
    expect(h.replies()[0].text).toBe("发好啦，去空间看看");
  }, 20000);

  it("POST /moments 失败：只回失败短句，正文不进聊天", async () => {
    const h = await createHarness({
      config: { momentsAutoMaxPerDay: 0 },
      momentPostStatus: 500,
      conversations: [{ id: "ai:default", kind: "ai", title: "大肥鱼" }],
    });
    await h.waitOnline();
    h.sendUserText("ai:default", "发条动态");
    const call = await h.waitPrompt((item) => h.ptext(item).includes(MOMENT_RULE_FLAG), "显式发说说 prompt");
    call.respond("[说说]\n今天心情不错。");
    await h.waitFor(() => h.replies().length === 1, "失败短确认");
    expect(h.replies()[0].text).toBe("说说没发出去，等会儿再试一次？");
    expect(h.momentPosts()).toHaveLength(1);
    expect(h.moments()).toHaveLength(0);
    expect(h.replies().every((reply) => !reply.text.includes("今天心情不错"))).toBe(true);
  }, 20000);

  it("只有 [说说] 没有正文：不发，只回失败短句", async () => {
    const h = await createHarness({
      config: { momentsAutoMaxPerDay: 0 },
      conversations: [{ id: "ai:default", kind: "ai", title: "大肥鱼" }],
    });
    await h.waitOnline();
    h.sendUserText("ai:default", "写条说说");
    const call = await h.waitPrompt((item) => h.ptext(item).includes(MOMENT_RULE_FLAG), "显式发说说 prompt");
    call.respond("好呀\n[说说]");
    await h.waitFor(() => h.replies().length === 1, "失败短确认");
    expect(h.replies()[0].text).toBe("说说没发出去，等会儿再试一次？");
    expect(h.momentPosts()).toHaveLength(0);
  }, 20000);

  it("普通聊天不注入规则；模型自己写 [说说] 也不会发，标记不泄露到聊天", async () => {
    const h = await createHarness({
      config: { momentsAutoMaxPerDay: 0 },
      conversations: [{ id: "ai:default", kind: "ai", title: "大肥鱼" }],
    });
    await h.waitOnline();
    h.sendUserText("ai:default", "今天好累");
    const call = await h.waitPrompt((item) => h.ptext(item).includes("主人说：\n今天好累"), "普通聊天 prompt");
    expect(h.ptext(call)).not.toContain(MOMENT_RULE_FLAG);
    call.respond("今天辛苦啦\n[说说]\n今天好累");
    await h.waitFor(() => h.replies().length > 0, "普通聊天回复");
    expect(h.momentPosts()).toHaveLength(0);
    const joined = h.replies().map((reply) => reply.text).join("\n");
    expect(joined).toContain("今天辛苦啦");
    expect(joined).not.toContain("[说说]");
  }, 20000);
});
