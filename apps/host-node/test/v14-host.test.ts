import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HostService, TranslationError } from "../src/host.js";
import { resolvePaths } from "../src/paths.js";

process.env.WHALE_NO_BRIDGE = "1";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(fn: () => T | undefined | null, label = "条件", timeout = 2000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error("等待超时：" + label);
    await sleep(10);
  }
}

interface EventRecord { type: string; data: any }

function makeHost(options: { translationTimeoutMs?: number } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "whale-v14-host-"));
  const host = new HostService(resolvePaths(dir), { translationTimeoutMs: options.translationTimeoutMs, linkPreviewCardDeadlineMs: 200 });
  host.init();
  const events: EventRecord[] = [];
  host.on("event", (event: EventRecord) => events.push(event));
  return { host, dir, events };
}

const cleanup: Array<{ host: HostService; dir: string }> = [];
afterEach(async () => {
  while (cleanup.length) {
    const item = cleanup.pop()!;
    try { await item.host.dispose(); } catch { /* ignore */ }
    try { rmSync(item.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const newHost = (options: { translationTimeoutMs?: number } = {}) => {
  process.env.WHALE_WS_PORT = "0";
  process.env.WHALE_MEDIA_PORT = "0";
  process.env.WHALE_API_PORT = "0";
  const made = makeHost(options);
  cleanup.push(made);
  return made;
};

const jobs = (events: EventRecord[]) => events.filter((e) => e.type === "translate").map((e) => e.data);
const translations = (events: EventRecord[]) => events.filter((e) => e.type === "translation").map((e) => e.data);

describe("v1.4 会话扩展字段（#8）", () => {
  it("新建会话带人格/语言/关系/头像/自动翻译；默认值正确", async () => {
    const { host } = newHost();
    const plain = await host.createConversation("普通", "");
    expect(plain).toMatchObject({ kind: "ai", role: "", language: "zh", autoTranslate: true });
    expect(plain.persona ?? "").toBe("");
    expect(plain.relationship ?? "").toBe("");
    expect(plain.avatarMediaId ?? "").toBe("");
    const full = await host.createConversation("小满", "补习日语", {
      persona: "# 人格卡 · 小满\n你是小满。",
      language: "ja",
      relationship: "同学",
      avatarMediaId: "abc123",
      autoTranslate: false,
    });
    expect(full).toMatchObject({ title: "小满", role: "补习日语", language: "ja", relationship: "同学", avatarMediaId: "abc123", autoTranslate: false });
    expect(full.persona).toContain("人格卡");
    const stored = host.store.conversations().find((c) => c.id === full.id);
    expect(stored).toMatchObject({ language: "ja", relationship: "同学", avatarMediaId: "abc123", autoTranslate: false });
    expect(host.sortedConversations().find((c) => c.id === full.id)?.persona).toContain("你是小满");
  });

  it("部分更新保留其它字段；空串清空人格/关系/头像；非法语言回中文", async () => {
    const { host } = newHost();
    const made = await host.createConversation("小满", "", {
      persona: "你是小满。", language: "ja", relationship: "同学", avatarMediaId: "abc123", autoTranslate: false,
    });
    const one = host.updateConversation(made.id, { relationship: "朋友" });
    expect(one?.relationship).toBe("朋友");
    expect(one?.persona).toBe("你是小满。");
    expect(one?.language).toBe("ja");
    expect(one?.autoTranslate).toBe(false);
    const two = host.updateConversation(made.id, { persona: "", avatarMediaId: "", language: "xx", autoTranslate: true });
    expect(two?.persona).toBe("");
    expect(two?.avatarMediaId).toBe("");
    expect(two?.language).toBe("zh");
    expect(two?.autoTranslate).toBe(true);
    expect(two?.relationship).toBe("朋友");
    expect(host.updateConversation("ai:missing", { title: "x" })).toBeNull();
  });

  it("字段上限：关系 12 字、人格 20000 字；不合法头像被清空", async () => {
    const { host } = newHost();
    const made = await host.createConversation("长", "", {
      relationship: "一二三四五六七八九十十一十二十三",
      persona: "甲".repeat(20050),
      avatarMediaId: "../evil path",
    });
    expect(Array.from(made.relationship ?? "")).toHaveLength(12);
    expect((made.persona ?? "").length).toBe(20000);
    expect(made.avatarMediaId ?? "").toBe("");
  });
});

describe("v1.4 对话翻译编排（#5）", () => {
  it("我的中文自动翻成对方语言；AI 外语回复自动翻成中文；原文不动、译文不进消息", async () => {
    const { host, events } = newHost();
    host.attachPlugin("test");
    const chat = await host.createConversation("日语朋友", "", { language: "ja", relationship: "同学" });
    const sent = await host.sendText("今天好累", { chatId: chat.id });
    const first = await waitFor(() => jobs(events)[0], "我的消息翻译任务");
    expect(first).toMatchObject({ messageId: sent.id, chatId: chat.id, targetLang: "ja", text: "今天好累" });
    expect(first.sourceLang).toBe("auto");
    expect(JSON.stringify(sent.payload)).not.toContain("translation");
    expect((sent.payload as any).text).toBe("今天好累");
    expect(translations(events).at(-1)).toMatchObject({ messageId: sent.id, status: "pending", lang: "ja" });
    const accepted = host.handleTranslationResult({ jobId: first.jobId, ok: true, text: "今日はとても疲れた", sourceLang: "zh" });
    expect(accepted).toEqual({ ok: true, accepted: true });
    const ready = await waitFor(() => translations(events).find((t) => t.status === "ready"), "我的译文 ready");
    expect(ready).toMatchObject({ messageId: sent.id, lang: "ja", text: "今日はとても疲れた" });
    expect(host.translationsForChat(chat.id)).toEqual([
      expect.objectContaining({ messageId: sent.id, lang: "ja", text: "今日はとても疲れた" }),
    ]);
    // AI 的外语回复 → 中文翻译；AI 收到的是原文（翻译不改变消息，也不产生额外 prompt）
    const reply = await host.replyAsDsh(chat.id, "お疲れさま");
    const second = await waitFor(() => jobs(events)[1], "AI 消息翻译任务");
    expect(second).toMatchObject({ messageId: reply.id, targetLang: "zh", text: "お疲れさま" });
    host.handleTranslationResult({ jobId: second.jobId, ok: true, text: "辛苦啦", sourceLang: "ja" });
    await waitFor(() => translations(events).filter((t) => t.status === "ready")[1], "AI 译文 ready");
    expect(host.translationsForChat(chat.id).map((t) => t.lang).sort()).toEqual(["ja", "zh"]);
    expect((reply.payload as any).text).toBe("お疲れさま");
  });

  it("我的外语消息（日语）翻成中文；AI 的中文回复不翻；非 AI 对话不翻", async () => {
    const { host, events } = newHost();
    host.attachPlugin("test");
    const chat = await host.createConversation("日语朋友", "", { language: "ja" });
    const jp = await host.sendText("今日は疲れた", { chatId: chat.id });
    const job = await waitFor(() => jobs(events)[0], "日语消息任务");
    expect(job).toMatchObject({ messageId: jp.id, targetLang: "zh" });
    host.handleTranslationResult({ jobId: job.jobId, ok: true, text: "今天累了" });
    await waitFor(() => host.translationsForChat(chat.id).find((t) => t.lang === "zh"), "日语消息中文译文");
    const before = jobs(events).length;
    const cnReply = await host.replyAsDsh(chat.id, "辛苦啦");
    expect(cnReply.sender).toBe("dsh");
    await sleep(30);
    expect(jobs(events)).toHaveLength(before);
    await host.sendText("今天好累", { chatId: "chat" });
    await sleep(30);
    expect(jobs(events)).toHaveLength(before);
  });

  it("自动翻译开关关闭后不自动排任务，但可手动翻译；缓存命中不重复排", async () => {
    const { host, events } = newHost();
    host.attachPlugin("test");
    const chat = await host.createConversation("日语朋友", "", { language: "ja", autoTranslate: false });
    const sent = await host.sendText("今天好累", { chatId: chat.id });
    await sleep(30);
    expect(jobs(events)).toHaveLength(0);
    const queued = host.requestTranslation(sent.id);
    expect(queued).toEqual({ ok: true, pending: true });
    const job = await waitFor(() => jobs(events)[0], "手动翻译任务");
    host.handleTranslationResult({ jobId: job.jobId, ok: true, text: "今日はとても疲れた" });
    await waitFor(() => host.translationsForChat(chat.id)[0], "手动译文");
    const count = jobs(events).length;
    const cached = host.requestTranslation(sent.id);
    expect(cached.ok).toBe(true);
    expect(cached.translation?.text).toBe("今日はとても疲れた");
    expect(jobs(events)).toHaveLength(count);
  });

  it("插件离线：自动静默跳过；手动返回 503；缓存/无需翻译正确返回", async () => {
    const { host, events } = newHost();
    const chat = await host.createConversation("日语朋友", "", { language: "ja" });
    const sent = await host.sendText("今天好累", { chatId: chat.id });
    await sleep(30);
    expect(jobs(events)).toHaveLength(0);
    let error: unknown;
    try { host.requestTranslation(sent.id); } catch (cause) { error = cause; }
    expect(error).toBeInstanceOf(TranslationError);
    expect((error as TranslationError).status).toBe(503);
    // AI 的中文消息无需翻译 → skipped（即使插件离线）
    host.attachPlugin("test");
    const reply = await host.replyAsDsh(chat.id, "辛苦啦");
    expect(host.requestTranslation(reply.id)).toEqual({ ok: true, skipped: true });
    // 默认 chat 不是 AI 对话
    const human = await host.sendText("在吗", { chatId: "chat" });
    let error2: unknown;
    try { host.requestTranslation(human.id); } catch (cause) { error2 = cause; }
    expect((error2 as TranslationError).status).toBe(400);
  });

  it("切换语言：旧译文不再返回、进行中任务结果被丢弃", async () => {
    const { host, events } = newHost();
    host.attachPlugin("test");
    const chat = await host.createConversation("外语朋友", "", { language: "ja" });
    const sent = await host.sendText("今天好累", { chatId: chat.id });
    const job = await waitFor(() => jobs(events)[0], "翻译任务");
    host.updateConversation(chat.id, { language: "en" });
    expect(host.translationsForChat(chat.id)).toEqual([]);
    const stale = host.handleTranslationResult({ jobId: job.jobId, ok: true, text: "I am tired" });
    expect(stale).toEqual({ ok: true, accepted: false });
    expect(host.translationsForChat(chat.id)).toEqual([]);
    expect(host.pendingTranslationCount).toBe(0);
    // 重新手动翻译 → 新目标英文
    host.requestTranslation(sent.id);
    const next = await waitFor(() => jobs(events)[1], "切换语言后的翻译任务");
    expect(next.targetLang).toBe("en");
  });

  it("编辑清旧译文并按新文本重翻；删除清译文", async () => {
    const { host, events } = newHost();
    host.attachPlugin("test");
    const chat = await host.createConversation("日语朋友", "", { language: "ja" });
    const sent = await host.sendText("今天好累", { chatId: chat.id });
    const job1 = await waitFor(() => jobs(events)[0], "第一次翻译");
    host.handleTranslationResult({ jobId: job1.jobId, ok: true, text: "今日はとても疲れた" });
    await waitFor(() => host.translationsForChat(chat.id)[0], "第一次译文");
    const edited = host.editMessage(sent.id, "今天很开心");
    expect(edited).toBeTruthy();
    expect(host.translationsForChat(chat.id)).toEqual([]);
    expect(translations(events).some((t) => t.status === "removed" && t.messageId === sent.id)).toBe(true);
    const job2 = await waitFor(() => jobs(events)[1], "编辑后重翻");
    expect(job2).toMatchObject({ messageId: sent.id, targetLang: "ja", text: "今天很开心" });
    host.handleTranslationResult({ jobId: job2.jobId, ok: true, text: "今日はとても嬉しい" });
    await waitFor(() => host.translationsForChat(chat.id).find((t) => t.text.includes("嬉しい")), "新译文");
    host.deleteMessage(sent.id);
    expect(host.translationsForChat(chat.id)).toEqual([]);
    expect(host.store.translationsForChat(chat.id)).toEqual([]);
  });

  it("翻译超时：标 error、清理任务、之后可重试", async () => {
    const { host, events } = newHost({ translationTimeoutMs: 60 });
    host.attachPlugin("test");
    const chat = await host.createConversation("日语朋友", "", { language: "ja" });
    await host.sendText("今天好累", { chatId: chat.id });
    const err = await waitFor(() => translations(events).find((t) => t.status === "error"), "超时错误");
    expect(err.error).toContain("超时");
    expect(host.pendingTranslationCount).toBe(0);
    expect(host.translationsForChat(chat.id)).toEqual([]);
  });
});
