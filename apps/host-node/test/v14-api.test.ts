import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HostService } from "../src/host.js";
import { log, resolvePaths } from "../src/paths.js";

process.env.WHALE_NO_BRIDGE = "1";
process.env.WHALE_WS_PORT = "0";
process.env.WHALE_MEDIA_PORT = "0";
process.env.WHALE_API_PORT = "0";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Sse {
  events: { type: string; data?: any }[];
  waitFor(type: string, predicate?: (event: any) => boolean, timeoutMs?: number): Promise<any>;
  close(): void;
}

async function openSse(url: string, token: string): Promise<Sse> {
  const controller = new AbortController();
  const separator = url.includes("?") ? "&" : "?";
  const response = await fetch(url + separator + "token=" + encodeURIComponent(token), {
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
            try { events.push(JSON.parse(line.slice(6))); } catch { /* ignore */ }
          }
          index = buffer.indexOf("\n\n");
        }
      }
    } catch { /* aborted */ }
  })();
  return {
    events,
    async waitFor(type, predicate = () => true, timeoutMs = 4000) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const found = events.find((event) => event.type === type && predicate(event));
        if (found) return found;
        await sleep(15);
      }
      throw new Error("等不到事件 " + type + "；收到 " + events.map((e) => e.type).join(","));
    },
    close() { controller.abort(); void pump; },
  };
}

const cleanups: Array<{ host: HostService; dir: string; sse: Sse[] }> = [];
afterEach(async () => {
  while (cleanups.length) {
    const item = cleanups.pop()!;
    for (const sse of item.sse) sse.close();
    try { await item.host.stop(); } catch { /* ignore */ }
    try { item.host.dispose(); } catch { /* ignore */ }
    try { rmSync(item.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

async function boot(options: ConstructorParameters<typeof HostService>[1] = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "whale-v14-api-"));
  const host = new HostService(resolvePaths(dir), options);
  host.init();
  await host.start();
  const base = "http://127.0.0.1:" + host.apiPort;
  const sse: Sse[] = [];
  cleanups.push({ host, dir, sse });
  const call = async (method: string, route: string, body?: unknown, token = true) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) headers["x-whale-token"] = host.apiToken;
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
  return { host, base, call, sse };
}

function simpleAnswers(meta: any): Record<string, { selected: string[] }> {
  const out: Record<string, { selected: string[] }> = {};
  for (const q of meta.questions) {
    if (q.mode !== "both") continue;
    out[q.id] = { selected: [q.options[0].id] };
  }
  return out;
}

describe("API token validation", () => {
  it("keeps local API credentials and private data directories owner-only on POSIX", async () => {
    const { host } = await boot();
    if (process.platform === "win32") return;

    const privatePaths = [
      host.paths.root,
      host.paths.mediaDir,
      host.paths.tmpDir,
      path.dirname(host.paths.logPath),
      path.join(host.paths.root, "api-token"),
    ];
    for (const target of privatePaths) {
      expect(statSync(target).mode & 0o077, target + " must not be accessible by group/other").toBe(0);
    }
  });

  it("rejects a symlink in place of the local API token file", async () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(path.join(tmpdir(), "whale-api-token-symlink-"));
    const paths = resolvePaths(dir);
    const tokenPath = path.join(paths.root, "api-token");
    const target = path.join(dir, "outside-token");
    await import("node:fs").then(({ writeFileSync, symlinkSync }) => {
      writeFileSync(target, "a".repeat(48), { mode: 0o600 });
      symlinkSync(target, tokenPath);
    });
    expect(() => new HostService(paths)).toThrow(/普通文件|符号链接/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("rotates the local API token atomically and revokes the previous token", async () => {
    const { host, base } = await boot();
    const previous = host.apiToken;
    const denied = await fetch(base + "/security/api-token/rotate", { method: "POST" });
    expect(denied.status).toBe(401);

    const rotated = await fetch(base + "/security/api-token/rotate", {
      method: "POST",
      headers: { "x-whale-token": previous },
    });
    expect(rotated.status).toBe(200);
    const body = await rotated.json() as { ok: boolean; token: string };
    expect(body.ok).toBe(true);
    expect(body.token).toMatch(/^[a-f0-9]{48}$/);
    expect(body.token).not.toBe(previous);
    expect(host.apiToken).toBe(body.token);

    expect((await fetch(base + "/devices", { headers: { "x-whale-token": previous } })).status).toBe(401);
    expect((await fetch(base + "/devices", { headers: { "x-whale-token": body.token } })).status).toBe(200);
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(path.join(host.paths.root, "api-token"), "utf8")).toBe(body.token);
  });

  it("rejects missing, duplicate, wrong-length and incorrect tokens", async () => {
    const { host, base } = await boot();
    expect(host.checkToken({})).toBe(false);
    expect(host.checkToken({ "x-whale-token": [host.apiToken, "attacker"] })).toBe(false);
    expect(host.checkToken({ "x-whale-token": host.apiToken.slice(1) })).toBe(false);
    expect(host.checkToken({ "x-whale-token": host.apiToken + "x" })).toBe(false);
    expect(host.checkToken({ "x-whale-token": host.apiToken })).toBe(true);

    // Query tokens are reserved for native EventSource streams; ordinary API
    // routes must not accept credentials in URLs where they can leak into logs.
    const queryOnly = await fetch(base + "/devices?token=" + encodeURIComponent(host.apiToken));
    expect(queryOnly.status).toBe(401);
    const headerAuth = await fetch(base + "/devices", {
      headers: { "x-whale-token": host.apiToken },
    });
    expect(headerAuth.status).toBe(200);
  });
});

describe("API error redaction", () => {
  it("does not return parser details from malformed chat imports", async () => {
    const { host, base } = await boot();
    const response = await fetch(base + "/import", {
      method: "POST",
      headers: { "content-type": "application/json", "x-whale-token": host.apiToken },
      body: '{"broken":',
    });
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body).toEqual({ error: "导入失败，请检查 JSON 格式和文件内容" });
    expect(JSON.stringify(body)).not.toContain("SyntaxError");
  });
});

describe("local log redaction", () => {
  it("redacts authentication secrets and flattens attacker-controlled line breaks", async () => {
    const { host } = await boot();
    const beforeCount = readFileSync(host.paths.logPath, "utf8").split(/\r?\n/).filter(Boolean).length;
    log(host.paths, [
      "Authorization: Bearer bearer-secret-material-12345",
      "x-whale-token: local-api-token-secret",
      'apiKey: "sk-deepseek-secret-material-12345"',
      "https://host.example/events?token=query-secret-value&view=compact",
      "opaque-key sk-orphaned-secret-material-12345",
      "first line\nforged log entry",
    ].join(" "));

    const lines = readFileSync(host.paths.logPath, "utf8").trimEnd().split(/\r?\n/);
    const last = lines[lines.length - 1] ?? "";
    expect(last).toContain("[REDACTED]");
    expect(last).toContain("[REDACTED_API_KEY]");
    expect(last).toContain("view=compact");
    expect(last).toContain("first line forged log entry");
    expect(last).not.toContain("bearer-secret-material-12345");
    expect(last).not.toContain("local-api-token-secret");
    expect(last).not.toContain("sk-deepseek-secret-material-12345");
    expect(last).not.toContain("query-secret-value");
    expect(lines.filter(Boolean)).toHaveLength(beforeCount + 1);
  });
});

describe("SSE resource pressure", () => {
  it("keeps concurrent UI/plugin streams isolated and releases all clients after disconnect", async () => {
    const { host, base, sse } = await boot();
    const uiClients: Sse[] = [];
    const pluginClients: Sse[] = [];
    try {
      for (let index = 0; index < 24; index += 1) {
        uiClients.push(await openSse(base + "/events", host.apiToken));
      }
      for (let index = 0; index < 12; index += 1) {
        pluginClients.push(await openSse(base + "/plugin/events", host.apiToken));
      }
      sse.push(...uiClients, ...pluginClients);
      await Promise.all(pluginClients.map((client) => client.waitFor("ready")));
      expect(host.uiOnline).toBe(true);
      expect(host.pluginOnline).toBe(true);

      uiClients[0]?.close();
      pluginClients[0]?.close();
      await sleep(50);
      expect(host.uiOnline).toBe(true);
      expect(host.pluginOnline).toBe(true);

      for (const client of uiClients) client.close();
      for (const client of pluginClients) client.close();

      for (let attempt = 0; attempt < 100 && (host.uiOnline || host.pluginOnline); attempt += 1) {
        await sleep(10);
      }
      expect(host.uiOnline).toBe(false);
      expect(host.pluginOnline).toBe(false);

      // The listeners remain usable after pressure and complete teardown.
      const uiAgain = await openSse(base + "/events", host.apiToken);
      const pluginAgain = await openSse(base + "/plugin/events", host.apiToken);
      sse.push(uiAgain, pluginAgain);
      await pluginAgain.waitFor("ready");
      expect(host.uiOnline).toBe(true);
      expect(host.pluginOnline).toBe(true);
      uiAgain.close();
      pluginAgain.close();
    } finally {
      for (const client of uiClients) client.close();
      for (const client of pluginClients) client.close();
    }
  });
});

describe("public media serving safety", () => {
  it("validates content IDs and ignores caller MIME when serving local media", async () => {
    const { host, base } = await boot();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const image = await host.saveMedia(png, "../photo.png", "text/html");
    // A renderer can use a normal <img> URL without exposing the API token.
    // Arbitrary websites must not receive wildcard CORS read access to chat media.
    const imageResponse = await fetch(base + "/media/" + image.id, {
      headers: { Origin: "https://attacker.example" },
    });
    expect(imageResponse.status).toBe(200);
    expect(imageResponse.headers.get("access-control-allow-origin")).toBeNull();
    expect(imageResponse.headers.get("content-type")).toBe("image/png");
    expect(imageResponse.headers.get("x-content-type-options")).toBe("nosniff");
    expect(imageResponse.headers.get("content-disposition")).toContain("inline;");
    expect(image.name).toBe(".._photo.png");

    const html = await host.saveMedia(Buffer.from("<script>alert(1)</script>"), "payload.html", "image/png");
    const htmlResponse = await fetch(base + "/media/" + html.id);
    expect(htmlResponse.status).toBe(200);
    expect(htmlResponse.headers.get("content-type")).toBe("application/octet-stream");
    expect(htmlResponse.headers.get("content-disposition")).toContain("attachment;");
    expect((await fetch(base + "/media/not-a-sha256-id")).status).toBe(404);
  });
});

describe("v1.4 API：会话字段 / 人格题 / 翻译", () => {
  it("POST/PATCH /conversations 新字段往返，空串清空，非法值归一化", async () => {
    const { call } = await boot();
    const created = await call("POST", "/conversations", {
      title: "小满", role: "", persona: "# 人格卡 · 小满", language: "ja", relationship: "同学", avatarMediaId: "abc123", autoTranslate: false,
    });
    expect(created.status).toBe(200);
    const conv = created.body.conversation;
    expect(conv).toMatchObject({ title: "小满", language: "ja", relationship: "同学", avatarMediaId: "abc123", autoTranslate: false });
    expect(conv.persona).toContain("人格卡");
    const patched = await call("PATCH", "/conversations", { id: conv.id, relationship: "朋友", persona: "", language: "bad", autoTranslate: true });
    expect(patched.status).toBe(200);
    expect(patched.body.conversation).toMatchObject({ relationship: "朋友", persona: "", language: "zh", autoTranslate: true, avatarMediaId: "abc123" });
    const list = await call("GET", "/conversations");
    expect(list.body.conversations.find((c: any) => c.id === conv.id)).toMatchObject({ relationship: "朋友", language: "zh", autoTranslate: true });
  });

  it("人格参考模板与题库：下载新参考、生成、校验错误、鉴权", async () => {
    const { host, base, call } = await boot();
    const tpl = await fetch(base + "/persona/template", {
      headers: { "x-whale-token": host.apiToken },
    });
    expect(tpl.status).toBe(200);
    expect(tpl.headers.get("content-type") ?? "").toContain("text/markdown");
    expect(tpl.headers.get("content-disposition") ?? "").toContain("whalechat-persona-reference.md");
    const tplText = await tpl.text();
    expect(tplText).toContain("# 人格卡");
    expect(tplText).toContain("## 硬格式");
    const metaRes = await call("GET", "/persona/quiz");
    expect(metaRes.status).toBe(200);
    const meta = metaRes.body;
    expect(meta.modes.map((m: any) => m.count)).toEqual([6, 12]);
    expect(meta.questions.some((q: any) => q.id === "relationship" && q.allowCustom)).toBe(true);
    expect(meta.relationshipPresets).toContain("朋友");
    const noToken = await call("POST", "/persona/quiz", { mode: "simple", name: "小满", answers: {} }, false);
    expect(noToken.status).toBe(401);
    const bad = await call("POST", "/persona/quiz", { mode: "simple", name: "", answers: {} });
    expect(bad.status).toBe(400);
    expect(String(bad.body.error)).toContain("名字");
    const answers = simpleAnswers(meta);
    const made = await call("POST", "/persona/quiz", { mode: "simple", name: "小满", answers });
    expect(made.status).toBe(200);
    expect(made.body).toMatchObject({ ok: true, name: "小满" });
    expect(made.body.markdown).toContain("小满");
    expect(made.body.markdown).toContain("## 硬格式");
    expect(made.body.relationship).toBeTruthy();
    expect(String(made.body.filename)).toContain("小满");
    expect(String(made.body.filename)).toContain("人格卡");
    const missing = { ...answers };
    delete missing.relationship;
    const incomplete = await call("POST", "/persona/quiz", { mode: "simple", name: "小满", answers: missing });
    expect(incomplete.status).toBe(400);
  });

  it("翻译事件流：translate 只给插件、translation 给 UI；结果写库并可查询；缓存命中", async () => {
    const { host, base, call } = await boot();
    const ui = await openSse(base + "/events", host.apiToken);
    const plugin = await openSse(base + "/plugin/events", host.apiToken);
    cleanups.at(-1)!.sse.push(ui, plugin);
    await plugin.waitFor("ready");
    const created = await call("POST", "/conversations", { title: "日语朋友", language: "ja" });
    const chatId = created.body.conversation.id;
    const sent = await host.sendText("今天好累", { chatId });
    const jobEvent = await plugin.waitFor("translate", (event) => event.data?.messageId === sent.id);
    expect(jobEvent.data).toMatchObject({ chatId, messageId: sent.id, targetLang: "ja", text: "今天好累" });
    expect(ui.events.some((e) => e.type === "translate")).toBe(false);
    await ui.waitFor("translation", (event) => event.data?.messageId === sent.id && event.data?.status === "pending");
    const pluginTruth = plugin.events.length;
    const result = await call("POST", "/translate/result", { jobId: jobEvent.data.jobId, ok: true, text: "今日はとても疲れた" });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ ok: true, accepted: true });
    const ready = await ui.waitFor("translation", (event) => event.data?.messageId === sent.id && event.data?.status === "ready");
    expect(ready.data).toMatchObject({ lang: "ja", text: "今日はとても疲れた" });
    await sleep(40);
    expect(plugin.events.slice(pluginTruth).some((e) => e.type === "translation")).toBe(false);
    const list = await call("GET", "/translations?chatId=" + encodeURIComponent(chatId));
    expect(list.status).toBe(200);
    expect(list.body.translations).toHaveLength(1);
    expect(list.body.translations[0]).toMatchObject({ messageId: sent.id, chatId, lang: "ja", text: "今日はとても疲れた" });
    const cached = await call("POST", "/translate", { messageId: sent.id });
    expect(cached.status).toBe(200);
    expect(cached.body).toMatchObject({ ok: true, translation: { messageId: sent.id, lang: "ja", text: "今日はとても疲れた" } });
    // 不存在的消息 / 不存在的 job
    const missing = await call("POST", "/translate", { messageId: "m_missing" });
    expect(missing.status).toBe(404);
    const stale = await call("POST", "/translate/result", { jobId: "tr_stale", ok: true, text: "x" });
    expect(stale.body).toEqual({ ok: true, accepted: false });
  });

  it("节假日状态与刷新接口：读取和刷新都需要 token；失败保留现有数据并回报 lastError", async () => {
    const fakeFetch: typeof fetch = async () => new Response("nope", { status: 404 });
    const { call } = await boot({ holidayFetch: fakeFetch, holidayAutoRefresh: false });
    const status = await call("GET", "/calendar/holiday-status");
    expect(status.status).toBe(200);
    expect(status.body.years).toEqual(expect.arrayContaining([2024, 2025, 2026, 2027]));
    expect(status.body.sources).toContain("内置数据");
    const denied = await call("POST", "/calendar/holiday-refresh", {}, false);
    expect(denied.status).toBe(401);
    const refreshed = await call("POST", "/calendar/holiday-refresh", {});
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.years).toEqual(expect.arrayContaining([2024, 2025, 2026, 2027]));
    expect(String(refreshed.body.lastError ?? "")).toContain("404");
  });
});

describe("聊天记录全量导出字段（桌面端导出 #4）", () => {
  it("/export?format=json&chatId= 按会话返回完整消息：含 replyTo、seq、status 与 payload.segments", async () => {
    const { host, call } = await boot();
    const created = await call("POST", "/conversations", { title: "导出测试" });
    const chatId = created.body.conversation.id as string;
    const other = await call("POST", "/conversations", { title: "其他会话" });
    const otherId = other.body.conversation.id as string;
    const first = await host.sendText("导出第一条", { chatId });
    const second = await host.sendText("回复第一条", { chatId, replyTo: first.id });
    await host.sendText("不应出现在本会话", { chatId: otherId });
    host.store.insertImported({
      id: "m_seg_export",
      chatId,
      sender: "dsh",
      ts: first.ts + 10,
      type: "text",
      payload: {
        type: "text",
        text: "看 https://example.com/a",
        segments: [
          { type: "text", text: "看 " },
          { type: "link", card: { url: "https://example.com/a", domain: "example.com", siteName: "示例站", kind: "web", title: "示例", description: "描述", imageMediaId: null } },
        ],
      },
    });

    const exported = await call("GET", "/export?format=json&chatId=" + encodeURIComponent(chatId));
    expect(exported.status).toBe(200);
    expect(exported.body.version).toBe(1);
    expect(exported.body.conversations).toHaveLength(1);
    const conversation = exported.body.conversations[0];
    expect(conversation.id).toBe(chatId);
    expect(conversation.title).toBe("导出测试");
    const messages = conversation.messages as any[];
    expect(messages.map((message) => message.id)).toEqual([first.id, second.id, "m_seg_export"]);
    expect(messages[0]).toMatchObject({
      id: first.id,
      chatId,
      sender: "pc",
      status: "sent",
      type: "text",
      text: "导出第一条",
    });
    expect(typeof messages[0].seq).toBe("number");
    expect(messages[0].payload).toMatchObject({ text: "导出第一条" });
    expect(messages[1].replyTo).toBe(first.id);
    const segmentMessage = messages[2];
    expect(segmentMessage.sender).toBe("dsh");
    expect(segmentMessage.payload.segments).toHaveLength(2);
    expect(segmentMessage.payload.segments[1].card).toMatchObject({
      url: "https://example.com/a",
      title: "示例",
      description: "描述",
    });
    expect(messages.some((message) => message.text === "不应出现在本会话")).toBe(false);
    // 无会话过滤时仍导出全部会话（旧备份路径不受影响）
    const all = await call("GET", "/export?format=json");
    expect(all.status).toBe(200);
    const allIds = (all.body.conversations as any[]).map((item) => item.id);
    expect(allIds).toEqual(expect.arrayContaining([chatId, otherId]));
    const exportedTarget = (all.body.conversations as any[]).find((item) => item.id === chatId);
    expect(exportedTarget.messages).toHaveLength(3);
  });
});
