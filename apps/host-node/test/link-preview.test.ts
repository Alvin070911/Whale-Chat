import { createServer } from "node:http";
import { describe, expect, it } from "vitest";

import { LinkPreviewer, fetchPinned, isPrivateIp, pinnedLookupResult, type LinkResolution } from "../src/link-preview.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]);
const PDF = Buffer.from("%PDF-1.4\nhello pdf\n");
const MP4 = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(32, 2)]);

type Route = { match: (url: string) => boolean; handle: (url: string, init?: RequestInit) => Response | Promise<Response> };

function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}
function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}
function bytes(value: Buffer, contentType: string, extra: Record<string, string> = {}): Response {
  return new Response(new Uint8Array(value), { status: 200, headers: { "content-type": contentType, "content-length": String(value.length), ...extra } });
}

function make(routes: Route[], options: { allowPrivate?: boolean; cardDeadlineMs?: number; resourceTimeoutMs?: number; calls?: { count: number } } = {}) {
  const media = new Map<string, { name: string; mime: string; size: number }>();
  let seq = 0;
  const calls = options.calls ?? { count: 0 };
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.count += 1;
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    for (const route of routes) {
      if (route.match(url)) return route.handle(url, init);
    }
    throw new Error("no mock route: " + url);
  };
  const previewer = new LinkPreviewer({
    saveMedia: (payload, name, mime) => {
      seq += 1;
      const id = "media-" + seq;
      media.set(id, { name, mime, size: payload.length });
      return { id, size: payload.length };
    },
    fetchImpl,
    allowPrivate: options.allowPrivate ?? true,
    cardDeadlineMs: options.cardDeadlineMs ?? 1500,
    resourceTimeoutMs: options.resourceTimeoutMs ?? 2000,
    cacheTtlMs: 60000,
  });
  return { previewer, media, calls };
}

const imageRoutes: Route[] = [
  { match: (url) => /\.(png|jpg|jpeg|webp|ico|svg)(\?|$)/.test(url), handle: () => bytes(PNG, "image/png") },
];

function firstLink(outputs: Awaited<ReturnType<LinkPreviewer["enrich"]>>) {
  const payload = outputs[0] as any;
  const segment = payload?.segments?.find((seg: any) => seg.type === "link");
  if (!segment) throw new Error("no link card: " + JSON.stringify(outputs).slice(0, 300));
  return segment.card;
}

describe("通用网页卡片", () => {
  it("抓 OG 标题/摘要/图/favicon，保留文字-卡片-文字与 fallback 原文", async () => {
    const { previewer, media } = make([
      {
        match: (url) => url === "https://example.com/post/1",
        handle: () => html(`<html><head><title>文章标题</title><meta property="og:title" content="OG 标题"><meta property="og:description" content="一段摘要 &amp; 更多"><meta property="og:site_name" content="示例站"><meta property="og:image" content="/cover.png"><link rel="icon" href="/favicon.ico"></head></html>`),
      },
      { match: (url) => url === "https://example.com/cover.png", handle: () => bytes(PNG, "image/png") },
      { match: (url) => url === "https://example.com/favicon.ico", handle: () => bytes(PNG, "image/x-icon") },
    ]);
    const outputs = await previewer.enrich("看这个 https://example.com/post/1 笑死");
    expect(outputs).toHaveLength(1);
    const payload = outputs[0] as any;
    expect(payload.text).toBe("看这个 https://example.com/post/1 笑死");
    expect(payload.segments.map((s: any) => s.type)).toEqual(["text", "link", "text"]);
    expect(payload.segments[0].text).toBe("看这个");
    expect(payload.segments[2].text).toBe("笑死");
    const card = payload.segments[1].card;
    expect(card).toMatchObject({ url: "https://example.com/post/1", domain: "example.com", siteName: "示例站", kind: "web", title: "OG 标题", description: "一段摘要 & 更多" });
    expect(card.imageMediaId).toBeTruthy();
    expect(card.faviconMediaId).toBeTruthy();
    expect(card.siteId).toBeUndefined();
    expect(media.size).toBe(2);
  });

  it("图片下载失败时卡片仍然发出（无图），不拖垮消息", async () => {
    const { previewer } = make([
      { match: (url) => url === "https://example.com/p", handle: () => html('<title>只有标题</title><meta property="og:image" content="https://cdn.example.com/broken.jpg">') },
      { match: (url) => url.includes("broken.jpg"), handle: () => { throw new Error("image timeout"); } },
    ]);
    const outputs = await previewer.enrich("https://example.com/p");
    const card = firstLink(outputs);
    expect(card.title).toBe("只有标题");
    expect(card.imageMediaId).toBeUndefined();
    expect(card.kind).toBe("web");
  });

  it("抓不到/404/错误标题：未知站点保留原 URL 纯文本", async () => {
    const { previewer } = make([
      { match: (url) => url === "https://example.com/missing", handle: () => html("nope", 404) },
      { match: (url) => url === "https://example.com/cf", handle: () => html("<title>Just a moment...</title>") },
      { match: (url) => url === "https://example.com/empty", handle: () => html("<title></title>") },
    ]);
    for (const url of ["https://example.com/missing", "https://example.com/cf", "https://example.com/empty"]) {
      const outputs = await previewer.enrich(url);
      expect(outputs).toEqual([{ type: "text", text: url }]);
    }
  });

  it("裸域名/短链跳转后能识别成卡片", async () => {
    const { previewer } = make([
      { match: (url) => url === "https://b23.tv/abc", handle: () => new Response(null, { status: 302, headers: { location: "https://www.bilibili.com/video/BV1GJ411x7h7?share_source=copy" } }) },
      { match: (url) => url === "https://www.bilibili.com/video/BV1GJ411x7h7?share_source=copy", handle: () => html("<title>b23 落地页</title>") },
      { match: (url) => url.startsWith("https://api.bilibili.com/x/web-interface/view"), handle: () => json({ code: 0, data: { bvid: "BV1GJ411x7h7", title: "测试视频", pic: "https://i1.hdslb.com/cover.jpg", desc: "简介", duration: 213, owner: { name: "UP 主" }, stat: { view: 109972791, danmaku: 153522 } } }) },
      { match: (url) => url === "https://i1.hdslb.com/cover.jpg", handle: () => bytes(PNG, "image/jpeg") },
      { match: (url) => url === "https://www.bilibili.com/favicon.ico", handle: () => bytes(PNG, "image/x-icon") },
    ]);
    const outputs = await previewer.enrich("b23.tv/abc");
    const card = firstLink(outputs);
    expect(card).toMatchObject({ siteId: "bilibili", kind: "video", title: "测试视频", author: "UP 主", duration: "03:33", domain: "bilibili.com", url: "https://www.bilibili.com/video/BV1GJ411x7h7" });
    expect(card.stats).toEqual(["▶ 1.1 亿", "弹幕 15.4 万"]);
    expect(card.imageMediaId).toBeTruthy();
  });

  it("最多转换 3 个 URL，第 4 个留在文字里", async () => {
    const { previewer } = make([
      { match: (url) => /^https:\/\/(a|b|c|d)\.com\/$/.test(url), handle: (url) => html("<title>" + url + "</title>") },
    ]);
    const outputs = await previewer.enrich("a.com b.com c.com d.com");
    const payload = outputs[0] as any;
    const cards = payload.segments.filter((s: any) => s.type === "link");
    expect(cards).toHaveLength(3);
    expect(payload.text).toBe("a.com b.com c.com d.com");
    expect(JSON.stringify(payload.segments)).toContain("d.com");
  });

  it("同 URL 24 小时缓存内不重复抓取", async () => {
    const calls = { count: 0 };
    const { previewer } = make([
      { match: (url) => url === "https://example.com/cache", handle: () => html("<title>缓存页</title>") },
    ], { calls });
    await previewer.enrich("https://example.com/cache");
    const afterFirst = calls.count;
    await previewer.enrich("https://example.com/cache");
    expect(calls.count).toBe(afterFirst);
  });
});

describe("站点定制卡片", () => {
  it("B站 API：封面、UP主、时长、播放/弹幕", async () => {
    const { previewer } = make([
      { match: (url) => url.startsWith("https://api.bilibili.com/x/web-interface/view"), handle: () => json({ code: 0, data: { bvid: "BV1GJ411x7h7", title: "【官方 MV】Never Gonna Give You Up", pic: "http://i1.hdslb.com/cover.jpg", desc: "官方 MV", duration: 213, owner: { name: "索尼音乐中国" }, stat: { view: 109972791, danmaku: 153522 } } }) },
      { match: (url) => url === "https://i1.hdslb.com/cover.jpg", handle: () => bytes(PNG, "image/jpeg") },
      { match: (url) => url === "https://www.bilibili.com/favicon.ico", handle: () => bytes(PNG, "image/x-icon") },
    ]);
    const outputs = await previewer.enrich("https://www.bilibili.com/video/BV1GJ411x7h7");
    const card = firstLink(outputs);
    expect(card).toMatchObject({ siteId: "bilibili", siteName: "哔哩哔哩", kind: "video", title: "【官方 MV】Never Gonna Give You Up", author: "索尼音乐中国", duration: "03:33", domain: "bilibili.com" });
    expect(card.stats).toEqual(["▶ 1.1 亿", "弹幕 15.4 万"]);
    expect(card.imageMediaId).toBeTruthy();
  });

  it("B站 API 挂了 → 抓页面 OG；页面也挂了 → 品牌兜底卡", async () => {
    const { previewer } = make([
      { match: (url) => url.startsWith("https://api.bilibili.com/"), handle: () => json({ code: -412 }, 200) },
      { match: (url) => url === "https://www.bilibili.com/video/BV1xx411c7mD", handle: () => html('<title>页面视频_哔哩哔哩_bilibili</title><meta property="og:image" content="https://i1.hdslb.com/p.jpg"><meta property="og:description" content="视频播放量 12345、弹幕量 67，视频作者 页面UP">') },
      { match: (url) => url === "https://i1.hdslb.com/p.jpg", handle: () => bytes(PNG, "image/jpeg") },
      { match: (url) => url === "https://www.bilibili.com/video/BV1yy411c7mD", handle: () => { throw new Error("network down"); } },
      { match: (url) => url === "https://www.bilibili.com/favicon.ico", handle: () => bytes(PNG, "image/x-icon") },
    ]);
    const page = firstLink(await previewer.enrich("https://www.bilibili.com/video/BV1xx411c7mD"));
    expect(page).toMatchObject({ kind: "video", title: "页面视频", author: "页面UP" });
    const fallback = firstLink(await previewer.enrich("https://www.bilibili.com/video/BV1yy411c7mD"));
    expect(fallback).toMatchObject({ siteId: "bilibili", kind: "video", title: "哔哩哔哩视频", description: "视频 BV1yy411c7mD" });
    expect(fallback.imageMediaId).toBeUndefined();
  });

  it("GitHub 仓库 API：owner 头像、star/fork/语言", async () => {
    const { previewer } = make([
      { match: (url) => url === "https://api.github.com/repos/Alvin070911/Whale-Chat", handle: () => json({ full_name: "Alvin070911/Whale-Chat", description: "鲸聊 WhaleChat", stargazers_count: 12, forks_count: 3, language: "TypeScript", html_url: "https://github.com/Alvin070911/Whale-Chat", owner: { login: "Alvin070911", avatar_url: "https://avatars.githubusercontent.com/u/1?v=4" } }) },
      { match: (url) => url.startsWith("https://avatars.githubusercontent.com/"), handle: () => bytes(PNG, "image/png") },
      { match: (url) => url === "https://github.com/favicon.ico", handle: () => bytes(PNG, "image/x-icon") },
    ]);
    const card = firstLink(await previewer.enrich("https://github.com/Alvin070911/Whale-Chat"));
    expect(card).toMatchObject({ siteId: "github", kind: "repo", title: "Alvin070911/Whale-Chat", description: "鲸聊 WhaleChat", author: "Alvin070911" });
    expect(card.stats).toEqual(["★ 12", "Fork 3", "TypeScript"]);
    expect(card.avatarMediaId).toBeTruthy();
  });

  it("GitHub 非仓库页面/API 失败 → 品牌兜底", async () => {
    const { previewer } = make([
      { match: (url) => url.startsWith("https://api.github.com/"), handle: () => json({ message: "rate limit" }, 403) },
      { match: (url) => url === "https://github.com/Alvin070911/Whale-Chat/issues/1", handle: () => html("<title>Issue #1 · Alvin070911/Whale-Chat</title>") },
      { match: (url) => url === "https://github.com/foo/bar", handle: () => new Response(null, { status: 404 }) },
    ]);
    const issue = firstLink(await previewer.enrich("https://github.com/Alvin070911/Whale-Chat/issues/1"));
    expect(issue).toMatchObject({ siteId: "github", kind: "web", title: "Issue #1 · Alvin070911/Whale-Chat" });
    const fallback = firstLink(await previewer.enrich("https://github.com/foo/bar"));
    expect(fallback).toMatchObject({ siteId: "github", kind: "repo", title: "foo/bar", description: "GitHub 仓库" });
  });

  it("网易云：歌曲名 + 歌手 + 封面；hash 路由归一化", async () => {
    const { previewer } = make([
      { match: (url) => url === "https://music.163.com/song?id=1901371647", handle: () => html('<title>孤勇者 - 陈奕迅 - 单曲 - 网易云音乐</title><meta property="og:title" content="孤勇者"><meta property="og:description" content="歌曲名《孤勇者》，由 陈奕迅 演唱"><meta property="og:image" content="http://p1.music.126.net/cover.jpg">') },
      { match: (url) => /^https?:\/\/p1\.music\.126\.net\/cover\.jpg$/.test(url), handle: () => bytes(PNG, "image/jpeg") },
      { match: (url) => url === "https://music.163.com/favicon.ico", handle: () => bytes(PNG, "image/x-icon") },
    ]);
    const card = firstLink(await previewer.enrich("https://music.163.com/#/song?id=1901371647"));
    expect(card).toMatchObject({ siteId: "netease", siteName: "网易云音乐", kind: "music", title: "孤勇者", author: "陈奕迅", domain: "music.163.com", url: "https://music.163.com/song?id=1901371647" });
    expect(card.imageMediaId).toBeTruthy();
  });

  it("YouTube：直连 oEmbed 失败时用 noembed 兜底", async () => {
    const { previewer } = make([
      { match: (url) => url.startsWith("https://www.youtube.com/oembed"), handle: () => { throw new Error("blocked"); } },
      { match: (url) => url.startsWith("https://noembed.com/embed"), handle: () => new Response(JSON.stringify({ title: "Never Gonna Give You Up", author_name: "Rick Astley", thumbnail_url: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg" }), { headers: { "content-type": "text/javascript" } }) },
      { match: (url) => url.startsWith("https://i.ytimg.com/"), handle: () => { throw new Error("blocked"); } },
    ]);
    const card = firstLink(await previewer.enrich("https://youtu.be/dQw4w9WgXcQ"));
    expect(card).toMatchObject({ siteId: "youtube", siteName: "YouTube", kind: "video", title: "Never Gonna Give You Up", author: "Rick Astley", domain: "youtube.com", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" });
  });

  it("YouTube：全部失败 → 品牌视频卡", async () => {
    const { previewer } = make([
      { match: (url) => url.startsWith("https://"), handle: () => { throw new Error("blocked"); } },
    ]);
    const card = firstLink(await previewer.enrich("https://youtu.be/dQw4w9WgXcQ"));
    expect(card).toMatchObject({ siteId: "youtube", kind: "video", title: "YouTube 视频", siteName: "YouTube" });
  });

  it("X：oEmbed 失败 → fxtwitter 兜底（作者/正文/互动数）", async () => {
    const { previewer } = make([
      { match: (url) => url.startsWith("https://publish.twitter.com/oembed"), handle: () => { throw new Error("blocked"); } },
      { match: (url) => url.startsWith("https://api.fxtwitter.com/jack/status/20"), handle: () => json({ tweet: { url: "https://x.com/jack/status/20", text: "just setting up my twttr", likes: 324461, retweets: 12000, author: { name: "jack", screen_name: "jack", avatar_url: "https://pbs.twimg.com/avatar.jpg" }, media: { photos: [{ url: "https://pbs.twimg.com/photo.jpg" }] } } }) },
      { match: (url) => url.startsWith("https://pbs.twimg.com/"), handle: () => { throw new Error("blocked"); } },
    ]);
    const card = firstLink(await previewer.enrich("https://x.com/jack/status/20"));
    expect(card).toMatchObject({ siteId: "x", siteName: "X", kind: "social", title: "jack", author: "@jack", description: "just setting up my twttr", domain: "x.com", url: "https://x.com/jack/status/20" });
    expect(card.stats).toEqual(["♥ 32.4 万", "🔁 1.2 万"]);
    expect(card.avatarMediaId).toBeUndefined();
  });

  it("X：所有接口失败 → 品牌兜底（带 @handle）", async () => {
    const { previewer } = make([{ match: (url) => url.startsWith("https://"), handle: () => { throw new Error("blocked"); } }]);
    const card = firstLink(await previewer.enrich("https://x.com/jack/status/20"));
    expect(card).toMatchObject({ siteId: "x", kind: "social", title: "X 上的帖子", author: "@jack", description: "在 X 上查看这条帖子" });
  });

  it("Discord 邀请：服务器名、成员/在线、图标", async () => {
    const { previewer } = make([
      { match: (url) => url.startsWith("https://discord.com/api/v10/invites/discord?with_counts=true"), handle: () => json({ code: "discord", approximate_member_count: 123456, approximate_presence_count: 4567, guild: { id: "1", name: "Discord 社区", description: "官方社区", icon: "abc" } }) },
      { match: (url) => url === "https://cdn.discordapp.com/icons/1/abc.png?size=160", handle: () => bytes(PNG, "image/png") },
    ]);
    const card = firstLink(await previewer.enrich("https://discord.gg/discord"));
    expect(card).toMatchObject({ siteId: "discord", siteName: "Discord", kind: "discord", title: "Discord 社区", description: "官方社区" });
    expect(card.stats).toEqual(["成员 12.3 万", "在线 4567"]);
    expect(card.imageMediaId).toBeTruthy();
  });

  it("ChatGPT/Claude 等 AI 站点：登录/地区错误页 → 品牌兜底；WorkBuddy 正常抓 OG", async () => {
    const { previewer } = make([
      { match: (url) => url === "https://claude.ai/", handle: () => html('<title>App unavailable in region | Claude</title>') },
      { match: (url) => url === "https://chatgpt.com/", handle: () => { throw new Error("timeout"); } },
      { match: (url) => url === "https://www.workbuddy.cn/", handle: () => html('<title>WorkBuddy - AI Agent 办公新范式</title><meta property="og:description" content="腾讯 WorkBuddy"><meta property="og:image" content="https://www.workbuddy.cn/og.png">') },
      { match: (url) => url.includes("workbuddy.cn/og.png"), handle: () => { throw new Error("blocked"); } },
    ]);
    const claude = firstLink(await previewer.enrich("https://claude.ai/"));
    expect(claude).toMatchObject({ siteId: "claude", siteName: "Claude", kind: "ai", title: "Claude", description: "在 Claude 上查看" });
    const gpt = firstLink(await previewer.enrich("https://chatgpt.com/"));
    expect(gpt).toMatchObject({ siteId: "chatgpt", kind: "ai", title: "ChatGPT", description: "在 ChatGPT 上查看" });
    const wb = firstLink(await previewer.enrich("https://www.workbuddy.cn/"));
    expect(wb).toMatchObject({ siteId: "workbuddy", kind: "ai", title: "WorkBuddy - AI Agent 办公新范式", description: "腾讯 WorkBuddy" });
  });
});

describe("直链资源 → 原生消息", () => {
  it("PDF/Word 直链下载成 file 消息，文件名来自 Content-Disposition", async () => {
    const { previewer, media } = make([
      { match: (url) => url === "https://example.com/download?id=9", handle: () => bytes(PDF, "application/pdf", { "content-disposition": "attachment; filename*=UTF-8''%E5%AD%A3%E5%BA%A6%E6%8A%A5%E5%91%8A.pdf" }) },
    ]);
    const outputs = await previewer.enrich("https://example.com/download?id=9");
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({ type: "file", name: "季度报告.pdf", size: PDF.length, mimeType: "application/pdf" });
    expect(media.size).toBe(1);
    expect((outputs[0] as any).mediaId).toBeTruthy();
  });

  it("图片/视频直链 → image/video 消息；URL 有后缀或按响应类型识别都行", async () => {
    const { previewer } = make([
      { match: (url) => url === "https://cdn.example.com/pic.png", handle: () => bytes(PNG, "image/png") },
      { match: (url) => url === "https://cdn.example.com/clip.mp4", handle: () => bytes(MP4, "video/mp4") },
      { match: (url) => url === "https://cdn.example.com/get?id=1", handle: () => bytes(PNG, "image/png") },
      { match: (url) => url === "https://cdn.example.com/get?id=2", handle: () => bytes(MP4, "video/mp4") },
    ]);
    const img = await previewer.enrich("https://cdn.example.com/pic.png");
    expect(img[0]).toMatchObject({ type: "image", size: PNG.length, mimeType: "image/png" });
    const vid = await previewer.enrich("https://cdn.example.com/clip.mp4");
    expect(vid[0]).toMatchObject({ type: "video", size: MP4.length, mimeType: "video/mp4", durationMs: 0 });
    const img2 = await previewer.enrich("https://cdn.example.com/get?id=1");
    expect(img2[0]).toMatchObject({ type: "image", mimeType: "image/png" });
    const vid2 = await previewer.enrich("https://cdn.example.com/get?id=2");
    expect(vid2[0]).toMatchObject({ type: "video", mimeType: "video/mp4" });
  });

  it("文字 + 文件直链 + 文字 → 文字 / 原生文件 / 文字 三条，顺序不变", async () => {
    const { previewer } = make([
      { match: (url) => url === "https://example.com/a.pdf", handle: () => bytes(PDF, "application/pdf", { "content-disposition": 'attachment; filename="a.pdf"' }) },
    ]);
    const outputs = await previewer.enrich("看这个 https://example.com/a.pdf 给你");
    expect(outputs.map((p) => p.type)).toEqual(["text", "file", "text"]);
    expect((outputs[0] as any).text).toBe("看这个");
    expect((outputs[1] as any).name).toBe("a.pdf");
    expect((outputs[2] as any).text).toBe("给你");
  });

  it("直链返回 HTML 登录页时不下载，保留原 URL", async () => {
    const { previewer } = make([
      { match: (url) => url === "https://example.com/secret.pdf", handle: () => html("<title>请登录</title>") },
    ]);
    const outputs = await previewer.enrich("https://example.com/secret.pdf");
    expect(outputs).toEqual([{ type: "text", text: "https://example.com/secret.pdf" }]);
  });

  it("超过大小上限时放弃，保留原 URL", async () => {
    const big = Buffer.alloc(1024, 1);
    const { previewer } = make([
      { match: (url) => url === "https://example.com/big.png", handle: () => new Response(new Uint8Array(big), { headers: { "content-type": "image/png", "content-length": String(20 * 1024 * 1024) } }) },
    ]);
    const outputs = await previewer.enrich("https://example.com/big.png");
    expect(outputs).toEqual([{ type: "text", text: "https://example.com/big.png" }]);
  });
});

describe("固定 DNS HTTP 传输集成", () => {
  it("只解析一次并连接到固定 IP，同时保留原始 Host", async () => {
    let receivedHost = "";
    const server = createServer((request, response) => {
      receivedHost = request.headers.host ?? "";
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("pinned transport");
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("本地测试服务器未绑定端口");
    let resolveCalls = 0;
    try {
      const response = await fetchPinned(
        `http://example.test:${address.port}/pinned`,
        undefined,
        true,
        async (hostname) => {
          expect(hostname).toBe("example.test");
          resolveCalls += 1;
          return [{ address: "127.0.0.1", family: 4 }];
        },
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("pinned transport");
      expect(resolveCalls).toBe(1);
      expect(receivedHost).toBe(`example.test:${address.port}`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("DNS 返回列表中混入私网地址时，在建立连接前整体拒绝", async () => {
    let resolveCalls = 0;
    await expect(fetchPinned(
      "http://example.test/",
      undefined,
      false,
      async () => {
        resolveCalls += 1;
        return [
          { address: "8.8.8.8", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ];
      },
    )).rejects.toThrow("内网/本机地址不抓取");
    expect(resolveCalls).toBe(1);
  });

  it("调用方取消请求时会中止底层 HTTP socket", async () => {
    const server = createServer((_request, response) => {
      const timer = setTimeout(() => response.end("too late"), 1000);
      timer.unref();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("本地测试服务器未绑定端口");
    const controller = new AbortController();
    try {
      const pending = fetchPinned(
        `http://example.test:${address.port}/slow`,
        { signal: controller.signal },
        true,
        async () => [{ address: "127.0.0.1", family: 4 }],
      );
      setTimeout(() => controller.abort(), 30);
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("固定 DNS lookup 回调", () => {
  it("按 Node 的 all 选项返回地址数组或单地址", () => {
    expect(pinnedLookupResult("203.0.113.10", 4, false)).toBe("203.0.113.10");
    expect(pinnedLookupResult("203.0.113.10", 4, true)).toEqual([
      { address: "203.0.113.10", family: 4 },
    ]);
  });
});

describe("IP 地址分类", () => {
  it("拒绝 IPv4 特殊网段及各种 IPv4 嵌入式 IPv6 绕过形式", () => {
    for (const address of [
      "192.0.0.8",
      "192.88.99.1",
      "::ffff:192.168.1.1",
      "::ffff:c0a8:0101",
      "0:0:0:0:0:ffff:c0a8:0101",
      "2002:c0a8:0101::1",
      "64:ff9b::c0a8:0101",
      "64:ff9b:1::c0a8:0101",
      "fc00::1",
      "fe80::1",
      "2001:db8::1",
      "2001:0:4136:e378:8000:63bf:3fff:fdd2",
      "2001:100::1",
    ]) {
      expect(isPrivateIp(address), address).toBe(true);
    }
    expect(isPrivateIp("8.8.8.8")).toBe(false);
    expect(isPrivateIp("2001:4860:4860::8888")).toBe(false);
    expect(isPrivateIp("[2001:4860:4860::8888]")).toBe(false);
    expect(isPrivateIp("[fd00::1]")).toBe(true);
    expect(isPrivateIp("2001:4860:4860::8888")).toBe(false);
  });
});

describe("安全边界", () => {
  it("内网/localhost/云元数据地址不抓取，也不调用 fetch", async () => {
    const calls = { count: 0 };
    const { previewer } = make([], { allowPrivate: false, calls });
    for (const url of ["http://127.0.0.1:8080/a", "http://localhost:47802/x", "http://169.254.169.254/latest/meta-data/", "http://192.168.1.1/"]) {
      const outputs = await previewer.enrich(url);
      expect(outputs).toEqual([{ type: "text", text: url }]);
    }
    expect(calls.count).toBe(0);
  });

  it("用户消息里夹带内网 URL：内网那条留文字，公网那条仍成卡片", async () => {
    const { previewer, calls } = make([
      { match: (url) => url === "https://example.com/a", handle: () => html("<title>公网页</title>") },
    ], { allowPrivate: false });
    const outputs = await previewer.enrich("公网 https://example.com/a 内网 http://127.0.0.1:8080/secret");
    expect(calls.count).toBeGreaterThan(0);
    const payload = outputs[0] as any;
    expect(payload.segments.some((s: any) => s.type === "link")).toBe(true);
    expect(payload.text).toContain("http://127.0.0.1:8080/secret");
  });
});
