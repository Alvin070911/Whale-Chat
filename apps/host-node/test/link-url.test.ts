import { describe, expect, it } from "vitest";

import {
  cleanText,
  decodeEntities,
  extractUrls,
  filenameFromDisposition,
  formatCount,
  formatDuration,
  looksLikeErrorTitle,
  mimeFromName,
  parseHtmlMeta,
  resourceKindOfUrl,
  siteForHost,
  trimUrlTail,
} from "../src/link-url.js";
import { buildMessageSequence, isPrivateIp } from "../src/link-preview.js";
import type { LinkResolution } from "../src/link-preview.js";

describe("链接识别 extractUrls", () => {
  it("识别带协议的网址、裸域名、www 和多个链接", () => {
    const text = "看这个 https://www.bilibili.com/video/BV1GJ411x7h7 笑死，还有 example.com/path 和 www.example.org/a?x=1";
    const matches = extractUrls(text);
    expect(matches.map((m) => m.url)).toEqual([
      "https://www.bilibili.com/video/BV1GJ411x7h7",
      "https://example.com/path",
      "https://www.example.org/a?x=1",
    ]);
    expect(matches[0]!.hasScheme).toBe(true);
    expect(matches[1]!.hasScheme).toBe(false);
    expect(matches[1]!.raw).toBe("example.com/path");
  });

  it("不把邮箱、版本号、IP 当裸域名", () => {
    expect(extractUrls("发到 foo@example.com 和 bar@bilibili.com")).toEqual([]);
    expect(extractUrls("版本 1.2.3，1.2.0 发行版")).toEqual([]);
    expect(extractUrls("本地 127.0.0.1:47802 和 localhost:47802")).toEqual([]);
  });

  it("去掉尾部中文标点/括号，保留成对括号", () => {
    expect(extractUrls("看 https://example.com/a。").map((m) => m.raw)).toEqual(["https://example.com/a"]);
    expect(extractUrls("（https://example.com/a）").map((m) => m.raw)).toEqual(["https://example.com/a"]);
    expect(extractUrls("看 https://en.wikipedia.org/wiki/Foo_(bar)。").map((m) => m.raw)).toEqual([
      "https://en.wikipedia.org/wiki/Foo_(bar)",
    ]);
    expect(trimUrlTail("https://example.com/a，")).toBe("https://example.com/a");
  });

  it("支持短链与裸域名路径", () => {
    const matches = extractUrls("b23.tv/abc123 和 x.com/jack/status/20 和 youtu.be/dQw4w9WgXcQ");
    expect(matches.map((m) => m.url)).toEqual([
      "https://b23.tv/abc123",
      "https://x.com/jack/status/20",
      "https://youtu.be/dQw4w9WgXcQ",
    ]);
    expect(matches[0]!.end).toBe(13);
    expect(matches[1]!.start).toBeGreaterThan(13);
    expect(matches[2]!.end).toBe("b23.tv/abc123 和 x.com/jack/status/20 和 youtu.be/dQw4w9WgXcQ".length);
  });

  it("四个链接都抽出来（enrich 里再限制最多转换 3 个）", () => {
    const text = "a.com b.com c.com d.com";
    expect(extractUrls(text).map((m) => m.url)).toEqual([
      "https://a.com/", "https://b.com/", "https://c.com/", "https://d.com/",
    ]);
  });
});

describe("站点识别与资源类型", () => {
  it("站点映射（含 WorkBuddy 国内/国际、youtu.be、b23.tv）", () => {
    expect(siteForHost("www.bilibili.com")?.id).toBe("bilibili");
    expect(siteForHost("b23.tv")?.id).toBe("bilibili");
    expect(siteForHost("music.163.com")?.id).toBe("netease");
    expect(siteForHost("youtu.be")?.id).toBe("youtube");
    expect(siteForHost("twitter.com")?.id).toBe("x");
    expect(siteForHost("discord.gg")?.id).toBe("discord");
    expect(siteForHost("workbuddy.cn")?.id).toBe("workbuddy");
    expect(siteForHost("workbuddy.ai")?.id).toBe("workbuddy");
    expect(siteForHost("example.com")).toBeUndefined();
  });

  it("后缀分类：图片/视频/文件/网页", () => {
    expect(resourceKindOfUrl("https://x.com/a.png")).toBe("image");
    expect(resourceKindOfUrl("https://x.com/a.MP4?x=1")).toBe("video");
    expect(resourceKindOfUrl("https://x.com/a.pdf")).toBe("file");
    expect(resourceKindOfUrl("https://x.com/doc.docx")).toBe("file");
    expect(resourceKindOfUrl("https://x.com/a.html")).toBeNull();
    expect(resourceKindOfUrl("https://x.com/a")).toBeNull();
  });

  it("mime / 内网 IP / 错误标题", () => {
    expect(mimeFromName("a.pdf")).toBe("application/pdf");
    expect(isPrivateIp("127.0.0.1")).toBe(true);
    expect(isPrivateIp("192.168.1.5")).toBe(true);
    expect(isPrivateIp("10.0.0.1")).toBe(true);
    expect(isPrivateIp("172.20.0.1")).toBe(true);
    expect(isPrivateIp("8.8.8.8")).toBe(false);
    expect(isPrivateIp("::1")).toBe(true);
    expect(isPrivateIp("fe80::1")).toBe(true);
    expect(isPrivateIp("2606:4700:4700::1111")).toBe(false);
    expect(isPrivateIp("169.254.169.254")).toBe(true);
    expect(looksLikeErrorTitle("App unavailable in region | Claude")).toBe(true);
    expect(looksLikeErrorTitle("404 Not Found")).toBe(true);
    expect(looksLikeErrorTitle("Example Domain")).toBe(false);
  });
});

describe("HTML 元数据解析", () => {
  it("解析 OG/Twitter/普通 meta、相对图片和 favicon、实体", () => {
    const html = `<!doctype html>
      <html><head>
      <title>Fallback &amp; Title</title>
      <meta content="OG 标题 &amp; 好看" property="og:title">
      <meta name="description" content="普通描述">
      <meta property="og:description" content="OG 描述 &quot;quoted&quot;">
      <meta content="https://cdn.example.com/cover.jpg" property="og:image">
      <meta property="og:site_name" content="示例站">
      <link rel="apple-touch-icon" href="/icons/apple.png">
      <link rel="shortcut icon" href="/favicon.ico">
      </head><body></body></html>`;
    const meta = parseHtmlMeta(html, "https://www.example.com/post/1");
    expect(meta.title).toBe("OG 标题 & 好看");
    expect(meta.description).toBe('OG 描述 "quoted"');
    expect(meta.siteName).toBe("示例站");
    expect(meta.imageUrl).toBe("https://cdn.example.com/cover.jpg");
    expect(meta.iconUrl).toBe("https://www.example.com/icons/apple.png");
    expect(meta.domain).toBe("example.com");
  });

  it("没有 og:title 时退回 title 标签；相对 og:image 基于 finalUrl", () => {
    const html = `<title>文章标题 - 站点</title><meta property="og:image" content="/img/a.png"><meta name="description" content="摘要"></html>`;
    const meta = parseHtmlMeta(html, "https://blog.example.com/a/b");
    expect(meta.title).toBe("文章标题 - 站点");
    expect(meta.imageUrl).toBe("https://blog.example.com/img/a.png");
    expect(meta.iconUrl).toBeUndefined();
  });

  it("实体与清理", () => {
    expect(decodeEntities("a &amp; b &#39;c&#39; &#x4e2d;")).toBe("a & b 'c' 中");
    expect(cleanText("  <b>你好</b>  &nbsp; 世界\n ")).toBe("你好 世界");
  });
});

describe("文件名与格式化", () => {
  it("Content-Disposition filename 与 filename*", () => {
    expect(filenameFromDisposition('attachment; filename="千本桜.docx"')).toBe("千本桜.docx");
    expect(filenameFromDisposition("attachment; filename*=UTF-8''%E5%8D%83%E6%9C%AC%E6%A1%9C.docx")).toBe("千本桜.docx");
    expect(filenameFromDisposition(null)).toBeUndefined();
  });

  it("数字与时长", () => {
    expect(formatCount(109972791)).toBe("1.1 亿");
    expect(formatCount(153522)).toBe("15.4 万");
    expect(formatCount(999)).toBe("999");
    expect(formatDuration(213)).toBe("03:33");
    expect(formatDuration(3725)).toBe("1:02:05");
    expect(formatDuration(0)).toBeUndefined();
  });
});

describe("消息序列拼装", () => {
  const match = (start: number, raw: string) => ({
    start, end: start + raw.length, raw, url: raw.startsWith("http") ? raw : "https://" + raw, hasScheme: raw.startsWith("http"),
  });
  const link = (url: string): LinkResolution => ({
    type: "link",
    card: { url, domain: "example.com", siteName: "示例", kind: "web", title: "标题" },
  });

  it("文字-卡片-文字 同一条消息；fallback text 保留原 URL", () => {
    const text = "看这个 https://example.com/a 笑死";
    const m = match(4, "https://example.com/a");
    const outputs = buildMessageSequence(text, [m], new Map([[m.start, link(m.url)]]));
    expect(outputs).toHaveLength(1);
    const payload = outputs[0] as any;
    expect(payload.type).toBe("text");
    expect(payload.text).toBe(text);
    expect(payload.segments).toEqual([
      { type: "text", text: "看这个" },
      { type: "link", card: expect.objectContaining({ title: "标题" }) },
      { type: "text", text: "笑死" },
    ]);
  });

  it("URL 在首尾时只有两行，URL 后的句号不单独成行", () => {
    const text = "https://example.com/a 笑死。";
    const m = match(0, "https://example.com/a");
    const outputs = buildMessageSequence(text, [m], new Map([[m.start, link(m.url)]]));
    const payload = outputs[0] as any;
    expect(payload.segments.map((s: any) => s.type)).toEqual(["link", "text"]);
    expect(payload.segments[1].text).toBe("笑死。");

    const text2 = "看这个 https://example.com/a。";
    const m2 = match(4, "https://example.com/a");
    const out2 = buildMessageSequence(text2, [m2], new Map([[m2.start, link(m2.url)]]));
    expect((out2[0] as any).segments.map((s: any) => s.type)).toEqual(["text", "link"]);
  });

  it("抓取失败的 URL 留文字里；混合成功/失败仍成卡片", () => {
    const text = "一 https://a.com/1 二 https://b.com/2 三";
    const m1 = match(2, "https://a.com/1");
    const m2 = match(19, "https://b.com/2");
    const outputs = buildMessageSequence(text, [m1, m2], new Map([[m1.start, link(m1.url)]]));
    const payload = outputs[0] as any;
    expect(payload.segments.map((s: any) => s.type)).toEqual(["text", "link", "text"]);
    expect(payload.segments[2].text).toContain("https://b.com/2");
  });

  it("直链资源变原生消息，前后文字各自成条，顺序不变", () => {
    const text = "看这个 https://example.com/a.pdf 给你";
    const m = match(4, "https://example.com/a.pdf");
    const resource: LinkResolution = { type: "resource", payload: { type: "file", mediaId: "m1", name: "a.pdf", size: 3, mimeType: "application/pdf" } };
    const outputs = buildMessageSequence(text, [m], new Map([[m.start, resource]]));
    expect(outputs.map((p) => p.type)).toEqual(["text", "file", "text"]);
    expect((outputs[0] as any).text).toBe("看这个");
    expect((outputs[2] as any).text).toBe("给你");
    expect(outputs.some((p: any) => p.segments)).toBe(false);
  });

  it("纯资源 URL 只输出一条原生消息（URL 后句号不产生空文字消息）", () => {
    const text = "https://example.com/a.pdf。";
    const m = match(0, "https://example.com/a.pdf");
    const resource: LinkResolution = { type: "resource", payload: { type: "file", mediaId: "m1", name: "a.pdf", size: 3, mimeType: "application/pdf" } };
    const outputs = buildMessageSequence(text, [m], new Map([[m.start, resource]]));
    expect(outputs).toHaveLength(1);
    expect(outputs[0]!.type).toBe("file");
  });

  it("多个资源连续出现时各成一条", () => {
    const text = "a.pdf b.pdf";
    const m1 = match(0, "a.pdf");
    const m2 = match(6, "b.pdf");
    const r1: LinkResolution = { type: "resource", payload: { type: "file", mediaId: "m1", name: "a.pdf", size: 1, mimeType: "application/pdf" } };
    const r2: LinkResolution = { type: "resource", payload: { type: "file", mediaId: "m2", name: "b.pdf", size: 1, mimeType: "application/pdf" } };
    const outputs = buildMessageSequence(text, [m1, m2], new Map([[m1.start, r1], [m2.start, r2]]));
    expect(outputs.map((p) => p.type)).toEqual(["file", "file"]);
  });
});
