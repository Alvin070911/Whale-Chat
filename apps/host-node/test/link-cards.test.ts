import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { HostService } from "../src/host.js";
import { resolvePaths } from "../src/paths.js";
import type { WhaleMessage } from "@whale/protocol";

process.env.WHALE_NO_BRIDGE = "1";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]);
const PDF = Buffer.from("%PDF-1.4\nlink card test pdf\n");

type Route = { match: (url: string) => boolean; handle: () => Response };
function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}
function bytes(value: Buffer, contentType: string, headers: Record<string, string> = {}): Response {
  return new Response(new Uint8Array(value), { status: 200, headers: { "content-type": contentType, "content-length": String(value.length), ...headers } });
}

let host: HostService;
let dir: string;
let calls = { count: 0 };

const routes: Route[] = [
  { match: (url) => url === "https://example.com/a", handle: () => html('<title>示例文章</title><meta property="og:title" content="示例文章标题"><meta property="og:description" content="文章摘要"><meta property="og:image" content="/cover.png"><meta property="og:site_name" content="示例站">') },
  { match: (url) => url === "https://example.com/cover.png", handle: () => bytes(PNG, "image/png") },
  { match: (url) => url === "https://example.com/favicon.ico", handle: () => bytes(Buffer.concat([PNG, Buffer.from([1, 2, 3])]), "image/x-icon") },
  { match: (url) => url === "https://example.com/doc.pdf", handle: () => bytes(PDF, "application/pdf", { "content-disposition": "attachment; filename*=UTF-8''%E7%A4%BA%E4%BE%8B%E6%96%87%E6%A1%A3.pdf" }) },
  { match: (url) => url === "https://cdn.example.com/pic.png", handle: () => bytes(PNG, "image/png") },
  { match: (url) => url === "https://example.com/boom", handle: () => { throw new Error("network down"); } },
];

const fakeFetch: typeof fetch = async (input) => {
  calls.count += 1;
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  for (const route of routes) if (route.match(url)) return route.handle();
  throw new Error("no mock route: " + url);
};

async function makeHost(): Promise<HostService> {
  dir = mkdtempSync(path.join(tmpdir(), "whale-link-host-"));
  const instance = new HostService(resolvePaths(dir), {
    linkPreviewFetch: fakeFetch,
    linkPreviewAllowPrivate: true,
    linkPreviewCardDeadlineMs: 1200,
    linkPreviewResourceTimeoutMs: 1500,
    linkPreviewCacheTtlMs: 60000,
  });
  instance.init();
  return instance;
}

function serverMessages(): WhaleMessage[] {
  return host.messages.filter((message) => message.chatId === "ai:default");
}

beforeEach(async () => {
  calls = { count: 0 };
  process.env.WHALE_WS_PORT = "0";
  process.env.WHALE_MEDIA_PORT = "0";
  process.env.WHALE_API_PORT = "0";
  host = await makeHost();
});

afterEach(() => {
  host.dispose();
  rmSync(dir, { recursive: true, force: true });
});

describe("主机集成：文字消息里的网址变卡片", () => {
  it("默认开启：文字-卡片-文字，图片落媒体库，fallback text 保留 URL", async () => {
    expect(host.prefsJson().linkCards).toBe(true);
    const sent = await host.sendText("看这个 https://example.com/a 笑死", { chatId: "ai:default" });
    expect(sent.payload.type).toBe("text");
    const payload = sent.payload as any;
    expect(payload.text).toBe("看这个 https://example.com/a 笑死");
    expect(payload.segments.map((s: any) => s.type)).toEqual(["text", "link", "text"]);
    const card = payload.segments[1].card;
    expect(card).toMatchObject({ title: "示例文章标题", description: "文章摘要", siteName: "示例站", kind: "web", domain: "example.com" });
    expect(card.imageMediaId).toBeTruthy();
    expect(card.faviconMediaId).toBeTruthy();
    const media = host.mediaRecord(card.imageMediaId);
    expect(media?.mime).toBe("image/png");
    expect(existsSync(host.mediaPathFor(card.imageMediaId))).toBe(true);
    expect(serverMessages()).toHaveLength(1);
  });

  it("AI 回复（replyAsDsh）同样变卡片", async () => {
    const sent = await host.replyAsDsh("ai:default", "看这个 https://example.com/a 不错");
    const payload = sent.payload as any;
    expect(payload.segments.some((s: any) => s.type === "link")).toBe(true);
    expect(sent.sender).toBe("dsh");
    expect(sent.chatId).toBe("ai:default");
  });

  it("抓取失败的 URL 保持纯文本，不阻塞发送", async () => {
    const text = "打不开 https://example.com/boom 算了";
    const sent = await host.sendText(text, { chatId: "ai:default" });
    expect(sent.payload).toEqual({ type: "text", text });
    expect(calls.count).toBeGreaterThan(0);
  });

  it("开关关闭后不抓取、原样发送；重新打开恢复", async () => {
    await host.savePrefs({ linkCards: false });
    const before = calls.count;
    const plain = await host.sendText("看这个 https://example.com/a 笑死", { chatId: "ai:default" });
    expect(plain.payload).toEqual({ type: "text", text: "看这个 https://example.com/a 笑死" });
    expect(calls.count).toBe(before);
    await host.savePrefs({ linkCards: true });
    const carded = await host.sendText("看这个 https://example.com/a 笑死", { chatId: "ai:default" });
    expect((carded.payload as any).segments?.length).toBe(3);
  });
});

describe("主机集成：直链文件 / 图片 / 视频", () => {
  it("PDF 直链下载成原生 file 消息（文件名来自 Content-Disposition）", async () => {
    const sent = await host.sendText("https://example.com/doc.pdf", { chatId: "ai:default" });
    expect(sent.payload.type).toBe("file");
    const payload = sent.payload as any;
    expect(payload).toMatchObject({ type: "file", name: "示例文档.pdf", size: PDF.length, mimeType: "application/pdf" });
    expect(host.mediaRecord(payload.mediaId)?.mime).toBe("application/pdf");
    expect(existsSync(host.mediaPathFor(payload.mediaId))).toBe(true);
  });

  it("文字 + PDF + 文字 → 三条消息，顺序/文本正确，第一条保留返回值", async () => {
    const before = serverMessages().length;
    const returned = await host.sendText("看这个 https://example.com/doc.pdf 给你", { chatId: "ai:default" });
    expect(returned.payload).toEqual({ type: "text", text: "看这个" });
    const added = serverMessages().slice(before);
    expect(added.map((m) => m.payload.type)).toEqual(["text", "file", "text"]);
    expect((added[0]!.payload as any).text).toBe("看这个");
    expect((added[1]!.payload as any).name).toBe("示例文档.pdf");
    expect((added[2]!.payload as any).text).toBe("给你");
    expect(added[0]!.seq).toBeLessThan(added[1]!.seq);
    expect(added[1]!.seq).toBeLessThan(added[2]!.seq);
  });

  it("图片直链下载成原生 image 消息", async () => {
    const sent = await host.sendText("https://cdn.example.com/pic.png", { chatId: "ai:default" });
    const payload = sent.payload as any;
    expect(payload).toMatchObject({ type: "image", size: PNG.length, mimeType: "image/png" });
    expect(host.mediaRecord(payload.mediaId)?.mime).toBe("image/png");
  });

  it("手机发来的文字含资源直链：保留原消息 id 作为第一条，额外资源消息新 id", async () => {
    const before = serverMessages().length;
    const incoming: WhaleMessage = {
      id: "m_mobile_1",
      chatId: "ai:default",
      sender: "mobile",
      senderId: "dev1",
      ts: Date.now(),
      seq: 0,
      status: "sending",
      payload: { type: "text", text: "看这个 https://example.com/doc.pdf 给你" },
    };
    // onIncomingMessage now revalidates the authenticated device registry after async work.
    // Model the same paired-device precondition as the WebSocket ingress path.
    host.store.savePeer({
      deviceId: "dev1",
      name: "链接预览测试设备",
      publicKeyBase64: "test-device-key",
      pairedAt: Date.now(),
    });
    await (host as any).onIncomingMessage(incoming, "dev1");
    const added = serverMessages().slice(before);
    expect(added.map((m) => m.payload.type)).toEqual(["text", "file", "text"]);
    expect(added[0]!.id).toBe("m_mobile_1");
    expect(added[1]!.id).not.toBe("m_mobile_1");
    expect(added.map((m) => m.senderId)).toEqual(["dev1", "dev1", "dev1"]);
    expect(added.every((m) => m.status === "delivered")).toBe(true);
    expect(host.store.recent(10).some((m) => m.id === "m_mobile_1")).toBe(true);
  });
});

describe("主机集成：Markdown 消息不拆链接卡片", () => {
  it("表格里的 URL 整条保留：不抓取、不生成 segments、不拆消息", async () => {
    const table = "| 名称 | 链接 |\n| --- | --- |\n| 示例 | https://example.com/a |";
    const sent = await host.sendText(table, { chatId: "ai:default" });
    expect(sent.payload).toEqual({ type: "text", text: table });
    expect(calls.count).toBe(0);
    expect(serverMessages()).toHaveLength(1);
  });

  it("代码块/直链资源 URL 整条保留，不转成原生文件消息", async () => {
    const text = "先别点，代码在这：\n```\nhttps://example.com/doc.pdf\n```";
    const sent = await host.sendText(text, { chatId: "ai:default" });
    expect(sent.payload).toEqual({ type: "text", text });
    expect(serverMessages().filter((m) => m.payload.type === "file")).toHaveLength(0);
    expect(calls.count).toBe(0);
  });

  it("单条普通短横线 + 裸 URL 仍按纯文本处理，该出卡片照出", async () => {
    const sent = await host.sendText("- 普通短横线 https://example.com/a", { chatId: "ai:default" });
    expect((sent.payload as any).segments?.length).toBeGreaterThan(0);
    expect(calls.count).toBeGreaterThan(0);
  });

  it("AI Markdown 回复（replyAsDsh）整条保留，不拆卡片/资源", async () => {
    const md = "## 参考\n\n- [示例](https://example.com/a)\n- [PDF](https://example.com/doc.pdf)";
    const sent = await host.replyAsDsh("ai:default", md);
    expect(sent.sender).toBe("dsh");
    expect(sent.payload).toEqual({ type: "text", text: md });
    expect(calls.count).toBe(0);
    expect(serverMessages()).toHaveLength(1);
  });
});

describe("主机集成：编辑与旧消息", () => {
  it("编辑带卡片的文字消息后卡片分段被清掉，避免显示过期卡片", async () => {
    const sent = await host.sendText("看这个 https://example.com/a 笑死", { chatId: "ai:default" });
    expect((sent.payload as any).segments).toBeTruthy();
    const edited = host.editMessage(sent.id, "改了文字 https://example.com/a 哈哈");
    expect(edited?.payload).toEqual({ type: "text", text: "改了文字 https://example.com/a 哈哈" });
    const reloaded = host.store.recent(10).find((m) => m.id === sent.id);
    expect(reloaded?.payload).toEqual({ type: "text", text: "改了文字 https://example.com/a 哈哈" });
  });

  it("旧消息（没 segments）不受影响", () => {
    const legacy: WhaleMessage = {
      id: "m_old", chatId: "ai:default", sender: "pc", ts: 1, seq: 1, status: "sent",
      payload: { type: "text", text: "旧消息 https://example.com/a" },
    };
    host.store.insert(legacy);
    expect(host.store.recent(10).find((m) => m.id === "m_old")?.payload).toEqual({ type: "text", text: "旧消息 https://example.com/a" });
  });
});
