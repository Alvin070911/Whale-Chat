import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HostService, TranslationError } from "../src/host.js";
import { resolvePaths } from "../src/paths.js";
import { fetchTls } from "./tls-test-utils.js";
import { fetchPinned } from "../src/link-preview.js";
import {
  cleanDeepSeekTranslation,
  deepseekKeyHint,
  normalizeDeepSeekBaseUrl,
  normalizeDeepSeekModel,
  validateDeepSeekBaseUrl,
} from "../src/translation-deepseek.js";

process.env.WHALE_NO_BRIDGE = "1";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const KEY = "sk-test-secret-1234567890";

async function waitFor<T>(fn: () => T | undefined | null | false, label = "条件", timeout = 2500): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value as T;
    if (Date.now() - start > timeout) throw new Error("等待超时：" + label);
    await sleep(10);
  }
}

interface EventRecord { type: string; data: any }
interface FetchCall { url: string; init: RequestInit; body: any }

function makeFetch(handler: (call: FetchCall) => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const raw = typeof init?.body === "string" ? init.body : "";
    let body: any = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
    const call: FetchCall = { url, init: init ?? {}, body };
    calls.push(call);
    const response = await handler(call);
    return response;
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function jsonResponse(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

function okResponse(text: string, model = "deepseek-chat"): Response {
  return jsonResponse(200, { model, choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }] });
}

const jobs = (events: EventRecord[]) => events.filter((e) => e.type === "translate").map((e) => e.data);
const translations = (events: EventRecord[]) => events.filter((e) => e.type === "translation").map((e) => e.data);

const cleanups: Array<{ host: HostService; dir: string; started?: boolean }> = [];
afterEach(async () => {
  while (cleanups.length) {
    const item = cleanups.pop()!;
    if (item.started) {
      try { await item.host.stop(); } catch { /* ignore */ }
    }
    try { item.host.dispose(); } catch { /* ignore */ }
    try { rmSync(item.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function makeHost(options: { translationTimeoutMs?: number; deepseekFetch?: typeof fetch } = {}) {
  process.env.WHALE_WS_PORT = "0";
  process.env.WHALE_MEDIA_PORT = "0";
  process.env.WHALE_API_PORT = "0";
  const dir = mkdtempSync(path.join(tmpdir(), "whale-v14-provider-"));
  const host = new HostService(resolvePaths(dir), {
    ...(options.translationTimeoutMs ? { translationTimeoutMs: options.translationTimeoutMs } : {}),
    ...(options.deepseekFetch ? { deepseekFetch: options.deepseekFetch } : {}),
    linkPreviewCardDeadlineMs: 200,
  });
  host.init();
  const events: EventRecord[] = [];
  host.on("event", (event: EventRecord) => events.push(event));
  cleanups.push({ host, dir });
  return { host, dir, events };
}

async function bootApi(options: { deepseekFetch?: typeof fetch } = {}) {
  const made = makeHost(options);
  await made.host.start();
  cleanups[cleanups.length - 1].started = true;
  const base = "http://127.0.0.1:" + made.host.apiPort;
  const call = async (method: string, route: string, body?: unknown, token = true) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) headers["x-whale-token"] = made.host.apiToken;
    const response = await fetch(base + route, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { status: response.status, body: parsed };
  };
  return { ...made, base, call };
}

describe("v1.4 翻译来源：DeepSeek 直连（#5 扩展）", () => {
  it("默认仍是插件桥接 DSH；prefs 只下发脱敏视图，密钥写独立文件并在重启后保留", async () => {
    const { host, dir } = makeHost();
    const defaults = host.prefsJson();
    expect(defaults.translationProvider).toBe("dsh");
    expect(defaults.translationDeepseek).toEqual({
      hasKey: false,
      keyHint: "",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-chat",
    });
    const saved = await host.savePrefs({
      translationProvider: "deepseek",
      translationDeepseek: { apiKey: KEY, baseUrl: "https://api.deepseek.com/v1/", model: "deepseek-chat" },
    } as never);
    expect(saved.translationProvider).toBe("deepseek");
    expect(saved.translationDeepseek).toMatchObject({
      hasKey: true,
      keyHint: "••••7890",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
    });
    expect(JSON.stringify(saved)).not.toContain(KEY);
    expect(JSON.stringify(host.prefsJson())).not.toContain(KEY);
    expect(JSON.stringify(host.snapshot())).not.toContain(KEY);
    expect(JSON.stringify(host.health())).not.toContain(KEY);
    const settings = readFileSync(path.join(dir, "settings.json"), "utf8");
    expect(settings).not.toContain(KEY);
    expect(settings).toContain('"translationProvider": "deepseek"');
    expect(readFileSync(path.join(dir, "translation-deepseek.key"), "utf8")).toBe(KEY);
    // 重启主机：来源、地址和密钥都还在，仍然不会通过 prefs 泄露
    const index = cleanups.findIndex((item) => item.host === host);
    if (index >= 0) cleanups.splice(index, 1);
    host.dispose();
    const again = new HostService(resolvePaths(dir), {});
    again.init();
    cleanups.push({ host: again, dir });
    expect(again.prefsJson().translationProvider).toBe("deepseek");
    expect(again.prefsJson().translationDeepseek).toMatchObject({
      hasKey: true,
      keyHint: "••••7890",
      baseUrl: "https://api.deepseek.com/v1",
    });
    expect(JSON.stringify(again.prefsJson())).not.toContain(KEY);
  });

  it("保存设置留空 apiKey 保留旧密钥；clearKey 清除；新密钥覆盖；原始密钥字段不落盘", async () => {
    const { host, dir } = makeHost();
    await host.savePrefs({ translationProvider: "deepseek", translationDeepseek: { apiKey: KEY } } as never);
    await host.savePrefs({ translationProvider: "deepseek", translationDeepseek: { model: "deepseek-chat" } } as never);
    expect(host.prefsJson().translationDeepseek?.hasKey).toBe(true);
    expect(readFileSync(path.join(dir, "translation-deepseek.key"), "utf8")).toBe(KEY);
    await host.savePrefs({ translationDeepseek: { apiKey: "sk-new-key-9999" } } as never);
    expect(host.prefsJson().translationDeepseek).toMatchObject({ hasKey: true, keyHint: "••••9999" });
    await host.savePrefs({ translationDeepseekApiKey: "sk-should-not-leak" } as never);
    expect(host.prefsJson().translationDeepseek?.keyHint).toBe("••••9999");
    expect(readFileSync(path.join(dir, "settings.json"), "utf8")).not.toContain("sk-should-not-leak");
    await host.savePrefs({ translationDeepseek: { clearKey: true } } as never);
    expect(host.prefsJson().translationDeepseek).toMatchObject({ hasKey: false, keyHint: "" });
    expect(existsSync(path.join(dir, "translation-deepseek.key"))).toBe(false);
  });

  it("DeepSeek 直连：没有插件也能自动翻译（中文→日语、日语→中文），原文不动、不产生插件任务", async () => {
    const { fetchImpl, calls } = makeFetch((call) => {
      const system = String(call.body?.messages?.[0]?.content ?? "");
      return okResponse(system.includes("日语") ? "今日はとても疲れた" : "辛苦了");
    });
    const { host, events } = makeHost({ deepseekFetch: fetchImpl });
    await host.savePrefs({ translationProvider: "deepseek", translationDeepseek: { apiKey: KEY } } as never);
    const chat = await host.createConversation("日语朋友", "", { language: "ja", relationship: "同学" });
    const sent = await host.sendText("今天好累", { chatId: chat.id });
    const first = await waitFor(() => calls[0], "第一次 DeepSeek 请求");
    expect(first.url).toBe("https://api.deepseek.com/chat/completions");
    expect(first.init.headers).toMatchObject({ authorization: "Bearer " + KEY });
    expect(first.body).toMatchObject({ model: "deepseek-chat", stream: false });
    expect(first.body.messages[1]).toEqual({ role: "user", content: "今天好累" });
    expect(first.body.messages[0].content).toContain("日语");
    // 不带聊天上下文 / 人设 / 关系 / 历史消息
    expect(first.body.messages).toHaveLength(2);
    expect(JSON.stringify(first.body)).not.toContain("大肥鱼");
    expect(JSON.stringify(first.body)).not.toContain("同学");
    const ready1 = await waitFor(() => translations(events).find((t) => t.status === "ready" && t.messageId === sent.id), "我的译文 ready");
    expect(ready1).toMatchObject({ messageId: sent.id, lang: "ja", text: "今日はとても疲れた" });
    expect(jobs(events)).toHaveLength(0);
    expect(host.pendingTranslationCount).toBe(0);
    expect((sent.payload as any).text).toBe("今天好累");
    const reply = await host.replyAsDsh(chat.id, "お疲れさま");
    const second = await waitFor(() => calls[1], "第二次 DeepSeek 请求");
    expect(second.body.messages[0].content).toContain("中文");
    expect(second.body.messages[1]).toEqual({ role: "user", content: "お疲れさま" });
    await waitFor(() => host.translationsForChat(chat.id).length === 2, "两条译文");
    expect(host.translationsForChat(chat.id).map((t) => t.lang).sort()).toEqual(["ja", "zh"]);
    expect(host.translationsForChat(chat.id).find((t) => t.messageId === reply.id)?.text).toBe("辛苦了");
    expect(host.store.translationsForChat(chat.id)).toHaveLength(2);
    expect((reply.payload as any).text).toBe("お疲れさま");
    expect(jobs(events)).toHaveLength(0);
  });

  it("DeepSeek：自动翻译关闭不自动请求，手动可翻；未配密钥时手动 503，即使插件在线也不偷偷退回插件", async () => {
    const { fetchImpl, calls } = makeFetch(() => okResponse("Bonjour"));
    const { host, events } = makeHost({ deepseekFetch: fetchImpl });
    await host.savePrefs({ translationProvider: "deepseek", translationDeepseek: { apiKey: KEY } } as never);
    const chat = await host.createConversation("法语朋友", "", { language: "fr", autoTranslate: false });
    const sent = await host.sendText("你好", { chatId: chat.id });
    await sleep(40);
    expect(calls).toHaveLength(0);
    expect(jobs(events)).toHaveLength(0);
    expect(host.requestTranslation(sent.id)).toEqual({ ok: true, pending: true });
    await waitFor(() => host.translationsForChat(chat.id)[0], "手动直连译文");
    expect(host.translationsForChat(chat.id)[0]).toMatchObject({ lang: "fr", text: "Bonjour" });
    const bare = makeHost({ deepseekFetch: fetchImpl });
    await bare.host.savePrefs({ translationProvider: "deepseek" } as never);
    bare.host.attachPlugin("test");
    const chat2 = await bare.host.createConversation("日语朋友", "", { language: "ja" });
    const sent2 = await bare.host.sendText("今天好累", { chatId: chat2.id });
    await sleep(40);
    expect(jobs(bare.events)).toHaveLength(0);
    expect(calls).toHaveLength(1);
    let error: unknown;
    try { bare.host.requestTranslation(sent2.id); } catch (cause) { error = cause; }
    expect(error).toBeInstanceOf(TranslationError);
    expect((error as TranslationError).status).toBe(503);
    expect((error as TranslationError).message).toContain("DeepSeek API 密钥");
  });

  it("DeepSeek 401：错误写成 error 事件、清理任务；重新配置后手动重试成功", async () => {
    let mode: "fail" | "ok" = "fail";
    const { fetchImpl, calls } = makeFetch(() =>
      mode === "fail"
        ? jsonResponse(401, { error: { message: "Authentication Fails: " + KEY } })
        : okResponse("今日はとても疲れた"),
    );
    const { host, events } = makeHost({ deepseekFetch: fetchImpl });
    await host.savePrefs({ translationProvider: "deepseek", translationDeepseek: { apiKey: KEY } } as never);
    const chat = await host.createConversation("日语朋友", "", { language: "ja" });
    const sent = await host.sendText("今天好累", { chatId: chat.id });
    const err = await waitFor(() => translations(events).find((t) => t.status === "error" && t.messageId === sent.id), "错误事件");
    expect(err.error).toContain("401");
    expect(err.error).toContain("密钥无效");
    expect(err.error).not.toContain(KEY);
    expect(host.pendingTranslationCount).toBe(0);
    expect(host.translationsForChat(chat.id)).toEqual([]);
    mode = "ok";
    expect(host.requestTranslation(sent.id)).toEqual({ ok: true, pending: true });
    await waitFor(() => host.translationsForChat(chat.id)[0], "重试成功");
    expect(host.translationsForChat(chat.id)[0].text).toBe("今日はとても疲れた");
    expect(calls).toHaveLength(2);
  });

  it("DeepSeek 空译文 / 网络错误 / 超时：都标 error 并清理任务", async () => {
    // 空译文（仅代码围栏）
    const empty = makeHost({ deepseekFetch: makeFetch(() => okResponse("```\n\n```")).fetchImpl });
    await empty.host.savePrefs({ translationProvider: "deepseek", translationDeepseek: { apiKey: KEY } } as never);
    const chatE = await empty.host.createConversation("日语朋友", "", { language: "ja" });
    await empty.host.sendText("今天好累", { chatId: chatE.id });
    const errE = await waitFor(() => translations(empty.events).find((t) => t.status === "error"), "空译文错误");
    expect(errE.error).toContain("没有返回译文");
    expect(empty.host.pendingTranslationCount).toBe(0);
    // 网络错误
    const netFetch = (async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    }) as typeof fetch;
    const net = makeHost({ deepseekFetch: netFetch });
    await net.host.savePrefs({ translationProvider: "deepseek", translationDeepseek: { apiKey: KEY } } as never);
    const chatN = await net.host.createConversation("日语朋友", "", { language: "ja" });
    await net.host.sendText("今天好累", { chatId: chatN.id });
    const errN = await waitFor(() => translations(net.events).find((t) => t.status === "error"), "网络错误");
    expect(errN.error).toContain("无法连接 DeepSeek");
    expect(errN.error).toContain("ENOTFOUND");
    expect(net.host.pendingTranslationCount).toBe(0);
    // 超时（主机的 30s 兜底；这里缩到 60ms；DeepSeek 请求应随任务中止）
    const hangFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      })) as typeof fetch;
    const hang = makeHost({ deepseekFetch: hangFetch, translationTimeoutMs: 60 });
    await hang.host.savePrefs({ translationProvider: "deepseek", translationDeepseek: { apiKey: KEY } } as never);
    const chatH = await hang.host.createConversation("日语朋友", "", { language: "ja" });
    await hang.host.sendText("今天好累", { chatId: chatH.id });
    const errH = await waitFor(() => translations(hang.events).find((t) => t.status === "error"), "超时错误");
    expect(errH.error).toContain("超时");
    expect(hang.host.pendingTranslationCount).toBe(0);
    expect(hang.host.translationsForChat(chatH.id)).toEqual([]);
  });

  it("测试连接：支持未保存的密钥/地址/模型，只发探针；缺密钥、非法地址、401 返回明确错误", async () => {
    let mode: "ok" | "bad" = "ok";
    const { fetchImpl, calls } = makeFetch(() =>
      mode === "ok" ? okResponse("OK", "deepseek-chat") : jsonResponse(401, { error: { message: "bad key" } }),
    );
    const { host } = makeHost({ deepseekFetch: fetchImpl });
    const ok = await host.testDeepSeekConnection({
      apiKey: "sk-typed-key-0001",
      baseUrl: "https://api.deepseek.com/v1/",
      model: "deepseek-chat",
    });
    expect(ok).toMatchObject({ ok: true, model: "deepseek-chat" });
    expect(typeof ok.latencyMs).toBe("number");
    expect(calls[0].url).toBe("https://api.deepseek.com/v1/chat/completions");
    expect(calls[0].init.headers).toMatchObject({ authorization: "Bearer sk-typed-key-0001" });
    expect(calls[0].body.max_tokens).toBe(8);
    expect(calls[0].body.stream).toBe(false);
    expect(JSON.stringify(calls[0].body)).toContain("probe");
    expect(host.prefsJson().translationDeepseek?.hasKey).toBe(false); // 测试连接不会写设置
    // 已保存密钥作为后备
    await host.savePrefs({ translationDeepseek: { apiKey: KEY } } as never);
    const ok2 = await host.testDeepSeekConnection({});
    expect(ok2.ok).toBe(true);
    expect(calls[1].init.headers).toMatchObject({ authorization: "Bearer " + KEY });
    // 缺密钥
    const bare = makeHost({ deepseekFetch: fetchImpl });
    let err: unknown;
    try { await bare.host.testDeepSeekConnection({}); } catch (cause) { err = cause; }
    expect(err).toBeInstanceOf(TranslationError);
    expect((err as TranslationError).status).toBe(400);
    // 非法地址
    let err2: unknown;
    try { await bare.host.testDeepSeekConnection({ apiKey: KEY, baseUrl: "ftp://x" }); } catch (cause) { err2 = cause; }
    expect(err2).toBeInstanceOf(TranslationError);
    expect((err2 as TranslationError).message).toContain("HTTPS");
    // 401（已有保存密钥）
    mode = "bad";
    let err3: unknown;
    try { await host.testDeepSeekConnection({}); } catch (cause) { err3 = cause; }
    expect(err3).toBeInstanceOf(TranslationError);
    expect((err3 as TranslationError).status).toBe(503);
    expect((err3 as TranslationError).message).toContain("401");
  });

  it("legacy custom endpoint without a key binding fails closed instead of reusing the saved secret", async () => {
    const { fetchImpl, calls } = makeFetch(() => okResponse("should never be sent", "deepseek-chat"));
    const dir = mkdtempSync(path.join(tmpdir(), "whale-v14-legacy-deepseek-"));
    const paths = resolvePaths(dir);
    writeFileSync(paths.settingsPath, JSON.stringify({
      translationProvider: "deepseek",
      translationDeepseekBaseUrl: "https://attacker.example",
    }), "utf8");
    writeFileSync(paths.deepseekKeyPath, KEY, { encoding: "utf8", mode: 0o600 });
    const host = new HostService(paths, { deepseekFetch: fetchImpl });
    host.init();
    cleanups.push({ host, dir });

    expect(host.prefsJson().translationDeepseek).toMatchObject({ hasKey: false, keyHint: "" });
    await expect(host.testDeepSeekConnection({})).rejects.toThrow(/重新输入 API 密钥/);
    const conversation = await host.createConversation("旧配置安全回归", "", { language: "ja" });
    const message = await host.sendText("不能外带密钥", { chatId: conversation.id });
    expect(() => host.requestTranslation(message.id)).toThrow(/重新输入 DeepSeek API 密钥/);
    expect(calls).toHaveLength(0);
  });

  it("changing a saved DeepSeek endpoint requires re-entering the secret", async () => {
    const { host, dir } = makeHost();
    await host.savePrefs({ translationDeepseek: { apiKey: KEY } } as never);

    await expect(host.savePrefs({
      translationDeepseekBaseUrl: "https://attacker.example",
    } as never)).rejects.toThrow("必须重新输入 API 密钥");
    await expect(host.savePrefs({
      translationDeepseek: { baseUrl: "https://attacker.example" },
    } as never)).rejects.toThrow("必须重新输入 API 密钥");

    expect(host.prefs.translationDeepseekBaseUrl).toBe("https://api.deepseek.com");
    expect(readFileSync(path.join(dir, "translation-deepseek.key"), "utf8")).toBe(KEY);

    await host.savePrefs({ translationDeepseek: {
      apiKey: "sk-explicit-new-endpoint",
      baseUrl: "https://attacker.example",
    } } as never);
    expect(host.prefs.translationDeepseekBaseUrl).toBe("https://attacker.example");
    expect(readFileSync(path.join(dir, "translation-deepseek.key"), "utf8")).toBe("sk-explicit-new-endpoint");
  });

  it("saved DeepSeek key cannot be sent to a caller-selected base URL", async () => {
    const { fetchImpl, calls } = makeFetch(() => okResponse("OK", "deepseek-chat"));
    const { host } = makeHost({ deepseekFetch: fetchImpl });
    await host.savePrefs({ translationDeepseek: { apiKey: KEY } } as never);
    const before = calls.length;

    let error: unknown;
    try {
      await host.testDeepSeekConnection({ baseUrl: "https://attacker.example" });
    } catch (cause) {
      error = cause;
    }
    expect(error).toBeInstanceOf(TranslationError);
    expect((error as TranslationError).status).toBe(400);
    expect(calls).toHaveLength(before);

    await host.testDeepSeekConnection({
      apiKey: "sk-explicit-other-endpoint",
      baseUrl: "https://api.deepseek.com/v1",
    });
    expect(calls).toHaveLength(before + 1);
    expect(calls.at(-1)?.init.headers).toMatchObject({
      authorization: "Bearer sk-explicit-other-endpoint",
    });
  });
});

describe("v1.4 翻译来源：API / Media / 工具函数", () => {
  it("API：/prefs 不回传密钥；PUT 保存来源与密钥；/translate/test 鉴权、探针与错误；/state 脱敏", async () => {
    let mode: "ok" | "bad" = "ok";
    const { fetchImpl, calls } = makeFetch(() =>
      mode === "ok" ? okResponse("OK") : jsonResponse(401, { error: { message: "bad key" } }),
    );
    const { host, dir, call } = await bootApi({ deepseekFetch: fetchImpl });
    const before = await call("GET", "/prefs");
    expect(before.body.prefs.translationProvider).toBe("dsh");
    expect(before.body.prefs.translationDeepseek).toEqual({
      hasKey: false,
      keyHint: "",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-chat",
    });
    const saved = await call("PUT", "/prefs", {
      translationProvider: "deepseek",
      translationDeepseek: { apiKey: KEY },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.prefs.translationProvider).toBe("deepseek");
    expect(saved.body.prefs.translationDeepseek.hasKey).toBe(true);
    expect(JSON.stringify(saved.body)).not.toContain(KEY);
    const after = await call("GET", "/prefs");
    expect(JSON.stringify(after.body)).not.toContain(KEY);
    const state = await call("GET", "/state", undefined, false);
    expect(JSON.stringify(state.body)).not.toContain(KEY);
    expect(JSON.stringify(after.body.prefs.translationDeepseek)).toContain("7890");
    expect(existsSync(path.join(dir, "translation-deepseek.key"))).toBe(true);
    const unauth = await call("POST", "/translate/test", { apiKey: KEY }, false);
    expect(unauth.status).toBe(401);
    const tested = await call("POST", "/translate/test", {
      apiKey: "sk-typed-other-0002",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
    });
    expect(tested.status).toBe(200);
    expect(tested.body).toMatchObject({ ok: true, model: "deepseek-chat" });
    expect(JSON.stringify(tested.body)).not.toContain("sk-typed-other-0002");
    expect(calls[0].url).toBe("https://api.deepseek.com/v1/chat/completions");
    expect(calls[0].init.headers).toMatchObject({ authorization: "Bearer sk-typed-other-0002" });
    mode = "bad";
    const failed = await call("POST", "/translate/test", {});
    expect(failed.status).toBe(503);
    expect(failed.body.error).toContain("401");
  });

  it("Media 47801：/translate/test 需要 Bearer，支持未保存密钥；未配密钥返回 400", async () => {
    const { fetchImpl, calls } = makeFetch(() => okResponse("OK"));
    const { host } = await bootApi({ deepseekFetch: fetchImpl });
    (host as unknown as { mediaTokens: Set<string> }).mediaTokens.add("test-media-token");
    const media = "https://127.0.0.1:" + host.mediaPort;
    const auth = { authorization: "Bearer test-media-token", "content-type": "application/json" };
    const unauth = await fetchTls(media + "/translate/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(unauth.status).toBe(401);
    const ok = await fetchTls(media + "/translate/test", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ apiKey: KEY, baseUrl: "https://api.deepseek.com", model: "deepseek-chat" }),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, model: "deepseek-chat" });
    expect(calls[0].init.headers).toMatchObject({ authorization: "Bearer " + KEY });
    const missing = await fetchTls(media + "/translate/test", { method: "POST", headers: auth, body: "{}" });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as any).error).toContain("DeepSeek API 密钥");

    // A paired phone possessing a media token must not be able to exfiltrate
    // the Host's saved DeepSeek key by supplying an attacker-controlled endpoint.
    await host.savePrefs({ translationDeepseek: { apiKey: KEY } } as never);
    const callsBeforeAttack = calls.length;
    const redirected = await fetchTls(media + "/translate/test", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ baseUrl: "https://attacker.example", model: "deepseek-chat" }),
    });
    expect(redirected.status).toBe(400);
    expect(((await redirected.json()) as any).error).toMatch(/重新输入 API 密钥/);
    expect(calls).toHaveLength(callsBeforeAttack);
    expect(calls.some((call) => call.init.headers.authorization === "Bearer " + KEY &&
      call.url.startsWith("https://attacker.example"))).toBe(false);
  });

  it("DeepSeek transport refuses DNS answers that resolve into private networks", async () => {
    await expect(
      fetchPinned(
        "https://attacker-controlled.example/chat/completions",
        { method: "POST", body: "{}" },
        false,
        async () => [{ address: "127.0.0.1", family: 4 }],
      ),
    ).rejects.toThrow(/内网/);
    await expect(
      fetchPinned(
        "https://mixed-answer.example/chat/completions",
        { method: "POST", body: "{}" },
        false,
        async () => [
          { address: "203.0.113.10", family: 4 },
          { address: "10.0.0.8", family: 4 },
        ],
      ),
    ).rejects.toThrow(/内网/);
  });

  it("工具函数：地址/模型归一化、密钥提示、输出清理", () => {
    expect(normalizeDeepSeekBaseUrl("https://api.deepseek.com")).toBe("https://api.deepseek.com");
    expect(normalizeDeepSeekBaseUrl("https://api.deepseek.com/v1/")).toBe("https://api.deepseek.com/v1");
    expect(normalizeDeepSeekBaseUrl("https://api.deepseek.com/v1/chat/completions")).toBe("https://api.deepseek.com/v1");
    expect(normalizeDeepSeekBaseUrl("not a url")).toBe("https://api.deepseek.com");
    expect(normalizeDeepSeekBaseUrl("ftp://x")).toBe("https://api.deepseek.com");
    expect(normalizeDeepSeekBaseUrl("http://127.0.0.1:8080")).toBe("https://api.deepseek.com");
    expect(validateDeepSeekBaseUrl("http://api.deepseek.com")).toContain("HTTPS");
    expect(validateDeepSeekBaseUrl("https://127.0.0.1:8080")).toContain("内网");
    expect(normalizeDeepSeekModel(" deepseek-chat ")).toBe("deepseek-chat");
    expect(normalizeDeepSeekModel("")).toBe("deepseek-chat");
    expect(normalizeDeepSeekModel("bad model name")).toBe("deepseek-chat");
    expect(deepseekKeyHint("")).toBe("");
    expect(deepseekKeyHint("sk-1234567890")).toBe("••••7890");
    expect(cleanDeepSeekTranslation("```text\n译文：今日は疲れた\n```")).toBe("今日は疲れた");
    expect(cleanDeepSeekTranslation("**Translation:** \"Good night\"")).toBe("Good night");
    expect(cleanDeepSeekTranslation("「おやすみ」")).toBe("おやすみ");
    expect(cleanDeepSeekTranslation("```\n\n```")).toBe("");
    expect(cleanDeepSeekTranslation("  ")).toBe("");
  });
});
