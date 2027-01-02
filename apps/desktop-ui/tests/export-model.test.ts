import { describe, expect, it } from "vitest";
import {
  buildExportPlan,
  exportArtifactMime,
  exportArtifactName,
  plainSummary,
  renderMarkdown,
  safeExportBaseName,
  type ExportAssetSpec,
  type LoadedAssetMap,
  type LoadedExportAsset,
} from "../src/export-model";
import { linkCardPresentation } from "../src/link-card-meta";
import { DAY0_TS, DAY1_LATE_TS, DAY1_TS, FIXED_NOW, OLD_TS, gifBytes, makeConversation, makeMessage, mediaIdOf, pngBytes, webpBytes } from "./helpers/export-fixtures";

const IMG_A = pngBytes(11);
const STICKER_IMG = pngBytes(12);
const LINK_THUMB = webpBytes(13);
const FAVICON = gifBytes(14);
const AVATAR = pngBytes(15);
const IMG_A_ID = mediaIdOf(IMG_A);
const STICKER_ID = mediaIdOf(STICKER_IMG);
const LINK_THUMB_ID = mediaIdOf(LINK_THUMB);
const FAVICON_ID = mediaIdOf(FAVICON);
const AVATAR_ID = mediaIdOf(AVATAR);
const BAD_ID = "a".repeat(64);

const LINK_CARD = {
  url: "https://www.bilibili.com/video/BV1xx?x=1",
  domain: "www.bilibili.com",
  siteId: "bilibili",
  siteName: "哔哩哔哩",
  kind: "video" as const,
  title: "测试视频",
  description: "一个 视频",
  author: "UP主",
  duration: "03:20",
  stats: ["1.2万播放"],
  imageMediaId: LINK_THUMB_ID,
  faviconMediaId: FAVICON_ID,
  avatarMediaId: AVATAR_ID,
};

function richMessages() {
  return [
    makeMessage({ id: "m1", sender: "pc", ts: DAY1_TS, payload: { type: "text", text: "第一行\n第二行" }, seq: 1 }),
    makeMessage({
      id: "m2",
      sender: "dsh",
      ts: DAY1_LATE_TS,
      seq: 2,
      payload: {
        type: "text",
        text: "看这个 https://www.bilibili.com/video/BV1xx?x=1 结尾",
        segments: [
          { type: "text", text: "看这个 " },
          { type: "link", card: LINK_CARD },
          { type: "text", text: " 结尾" },
        ],
      },
    }),
    makeMessage({ id: "m3", sender: "mobile", ts: DAY1_LATE_TS + 60000, seq: 3, payload: { type: "image", mediaId: IMG_A_ID, caption: "图片说明", width: 100, height: 80 } }),
    makeMessage({ id: "m4", sender: "pc", ts: DAY1_LATE_TS + 120000, seq: 4, payload: { type: "image", mediaId: IMG_A_ID } }),
    makeMessage({ id: "m5", sender: "pc", ts: DAY1_LATE_TS + 180000, seq: 5, payload: { type: "sticker", mediaId: STICKER_ID } }),
    makeMessage({ id: "m6", sender: "mobile", ts: DAY0_TS, seq: 6, replyTo: "m1", payload: { type: "text", text: "昨天的消息" } }),
  ];
}

function loadedAll(plan: ReturnType<typeof buildExportPlan>, options: { failKeys?: Set<string> } = {}): LoadedAssetMap {
  const map: LoadedAssetMap = new Map();
  for (const spec of plan.assets) {
    if (options.failKeys?.has(spec.key)) {
      map.set(spec.key, { spec, ok: false, error: "模拟读取失败" });
      continue;
    }
    let data: Uint8Array;
    let ext = "png";
    let mime = "image/png";
    if (spec.role === "message-sticker") data = STICKER_IMG;
    else if (spec.role === "link-thumb") { data = LINK_THUMB; ext = "webp"; mime = "image/webp"; }
    else if (spec.role === "link-favicon") { data = FAVICON; ext = "gif"; mime = "image/gif"; }
    else if (spec.role === "link-avatar") data = AVATAR;
    else data = IMG_A;
    map.set(spec.key, { spec, ok: true, mime, data, path: "assets/" + spec.baseName + "." + ext });
  }
  return map;
}

describe("导出规划：顺序、链接卡片与资源", () => {
  it("保持消息与 segments 顺序，并按角色去重收集资源", () => {
    const conversation = makeConversation();
    const messages = richMessages();
    const plan = buildExportPlan(conversation, messages, { now: FIXED_NOW });
    expect(plan.title).toBe("测试会话");
    expect(plan.messageCount).toBe(6);
    expect(plan.messages.map((row) => row.message.id)).toEqual(["m1", "m2", "m3", "m4", "m5", "m6"]);
    expect(plan.messages[0]!.blocks).toEqual([{ type: "text", text: "第一行\n第二行" }]);

    const m2 = plan.messages[1]!;
    expect(m2.blocks.map((block) => block.type)).toEqual(["text", "link", "text"]);
    const link = m2.blocks[1]!;
    if (link.type !== "link") throw new Error("expected link block");
    expect(link.card.url).toBe(LINK_CARD.url);
    expect(link.meta.title).toBe("测试视频");
    expect(link.meta.description).toBe("一个 视频");
    expect(link.meta.kind).toBe("video");
    expect(link.meta.siteName).toBe("哔哩哔哩");
    expect(link.thumbKey).toBeTruthy();
    expect(link.faviconKey).toBeTruthy();
    expect(link.avatarKey).toBeTruthy();

    expect(plan.assets.map((spec) => spec.role)).toEqual([
      "link-thumb",
      "link-favicon",
      "link-avatar",
      "message-image",
      "message-sticker",
    ]);
    expect(plan.assets.map((spec) => spec.baseName)).toEqual([
      "link-01",
      "link-favicon-01",
      "link-avatar-01",
      "image-01",
      "sticker-01",
    ]);
    const imageSpecs = plan.assets.filter((spec) => spec.role === "message-image");
    expect(imageSpecs).toHaveLength(1);
    expect(imageSpecs[0]!.mediaId).toBe(IMG_A_ID);
    expect(imageSpecs[0]!.messageNumber).toBe(3);
    expect(plan.assets.find((spec) => spec.role === "message-sticker")!.messageNumber).toBe(5);
    expect(plan.messages[2]!.blocks[0]!.type).toBe("image");
    expect(plan.messages[3]!.blocks[0]!.type).toBe("image");
    const firstImageKey = plan.messages[2]!.blocks[0]!.type === "image" ? plan.messages[2]!.blocks[0]!.assetKey : undefined;
    const secondImageKey = plan.messages[3]!.blocks[0]!.type === "image" ? plan.messages[3]!.blocks[0]!.assetKey : undefined;
    expect(firstImageKey).toBe(imageSpecs[0]!.key);
    expect(secondImageKey).toBe(firstImageKey);
  });

  it("链接卡片缺标题时沿用现有兜底标题与品牌", () => {
    const card = linkCardPresentation({ url: "https://www.bilibili.com/video/BV1", domain: "www.bilibili.com" });
    expect(card.kind).toBe("video");
    expect(card.brand.key).toBe("bilibili");
    expect(card.title).toBe("在哔哩哔哩上观看");
    expect(card.siteName).toBe("哔哩哔哩");
    expect(card.domain).toBe("bilibili.com");
    const generic = linkCardPresentation({ url: "https://example.com/a", siteName: "示例站", title: "T", description: " - " });
    expect(generic.kind).toBe("web");
    expect(generic.siteName).toBe("示例站");
    expect(generic.description).toBe("");
  });

  it("图片/文件/通话等消息类型保留为占位或图片，不丢消息", () => {
    const messages = [
      makeMessage({ id: "a", payload: { type: "image" } }),
      makeMessage({ id: "b", payload: { type: "sticker" } }),
      makeMessage({ id: "c", payload: { type: "file", name: "报告.pdf", mediaId: BAD_ID } }),
      makeMessage({ id: "d", payload: { type: "video", mediaId: BAD_ID } }),
      makeMessage({ id: "e", payload: { type: "voice", mediaId: BAD_ID } }),
      makeMessage({ id: "f", payload: { type: "system", text: "系统提示" } }),
      makeMessage({ id: "g", payload: { type: "call-offer" } }),
      makeMessage({ id: "h", payload: { type: "file", name: "图片.PNG", mimeType: "image/png", mediaId: IMG_A_ID } }),
    ];
    const plan = buildExportPlan(makeConversation(), messages, { now: FIXED_NOW });
    const byId = new Map(plan.messages.map((row) => [row.message.id, row]));
    expect(byId.get("a")!.blocks[0]).toMatchObject({ type: "image", role: "image", assetKey: undefined });
    expect(byId.get("b")!.blocks[0]).toMatchObject({ type: "image", role: "sticker", assetKey: undefined });
    expect(byId.get("c")!.blocks[0]).toEqual({ type: "placeholder", text: "[文件] 报告.pdf" });
    expect(byId.get("d")!.blocks[0]).toEqual({ type: "placeholder", text: "[视频]" });
    expect(byId.get("e")!.blocks[0]).toEqual({ type: "placeholder", text: "[语音]" });
    expect(byId.get("f")!.blocks[0]).toEqual({ type: "placeholder", text: "系统提示" });
    expect(byId.get("g")!.blocks[0]).toEqual({ type: "placeholder", text: "[通话]" });
    expect(byId.get("h")!.blocks[0]).toMatchObject({ type: "image", role: "image" });
    expect(plan.assets.some((spec) => spec.messageNumber === 8 && spec.role === "message-image")).toBe(true);
    // 普通文件里的 64 位 mediaId 不应被当成图片资源
    expect(plan.assets.some((spec) => spec.messageNumber === 3)).toBe(false);
  });

  it("回复引用解析为发送方与单行摘要", () => {
    const plan = buildExportPlan(makeConversation(), richMessages(), { now: FIXED_NOW });
    expect(plan.messages[5]!.reply).toEqual({ sender: "电脑", summary: "第一行 第二行" });
    expect(plainSummary(makeMessage({ payload: { type: "text", text: "x".repeat(80) } }))).toHaveLength(61);
  });
});

describe("Markdown 渲染", () => {
  it("ZIP 内 Markdown 使用相对路径，包含链接卡片、缩略图、图片说明与硬换行", () => {
    const conversation = makeConversation();
    const plan = buildExportPlan(conversation, richMessages(), { now: FIXED_NOW });
    const assets = loadedAll(plan);
    const md = renderMarkdown(conversation, plan, { mode: "relative", assets });
    expect(md).toContain("# 鲸聊 · 测试会话");
    expect(md).toContain("共 6 条消息");
    expect(md).toContain("assets/");
    expect(md).toContain("## 今天");
    expect(md).toContain("## 昨天");
    expect(md).toContain("**电脑** · 09:05");
    expect(md).toContain("第一行  \n第二行");
    expect(md).toContain("**大肥鱼** · 09:06");
    expect(md).toContain("[测试视频](<https://www.bilibili.com/video/BV1xx?x=1>)");
    expect(md).toContain("一个 视频");
    expect(md).toContain("UP主 · 03:20 · 1.2万播放");
    expect(md).toContain("哔哩哔哩 · bilibili.com");
    expect(md).toContain("链接：<https://www.bilibili.com/video/BV1xx?x=1>");
    expect(md).toContain("[![缩略图](assets/link-01.webp)](<https://www.bilibili.com/video/BV1xx?x=1>)");
    expect(md).toContain("![图片](assets/image-01.png)");
    expect(md).toContain("图片说明");
    expect(md).toContain("![表情包](assets/sticker-01.png)");
    expect(md.match(/assets\/image-01\.png/g)).toHaveLength(2);
    expect(md).toContain("> 回复 电脑：第一行 第二行");
    // 原顺序：文字 → 卡片 → 文字 → 图片 → 表情包 → 昨天的消息
    const idx = (needle: string) => md.indexOf(needle);
    expect(idx("看这个")).toBeGreaterThan(idx("第一行"));
    expect(idx("测试视频")).toBeGreaterThan(idx("看这个"));
    expect(idx("结尾")).toBeGreaterThan(idx("缩略图"));
    expect(idx("图片说明")).toBeGreaterThan(idx("结尾"));
    expect(idx("表情包")).toBeGreaterThan(idx("图片说明"));
    expect(idx("昨天的消息")).toBeGreaterThan(idx("表情包"));
  });

  it("单独 Markdown 内嵌 data URI，链接卡片缩略图也内嵌", () => {
    const conversation = makeConversation();
    const plan = buildExportPlan(conversation, richMessages(), { now: FIXED_NOW });
    const assets = loadedAll(plan);
    const md = renderMarkdown(conversation, plan, { mode: "embedded", assets });
    expect(md).toContain("图片与链接卡片缩略图已内嵌");
    expect(md).toContain("![图片](data:image/png;base64,");
    expect(md).toContain("![表情包](data:image/png;base64,");
    expect(md).toContain("[![缩略图](data:image/webp;base64,");
    expect(md).not.toMatch(/\]\(assets\//);
    expect(md).toContain("链接：<https://www.bilibili.com/video/BV1xx?x=1>");
  });

  it("加载失败的图片用可定位占位，正常图片不受影响；缺 mediaId 用 [图片]/[表情包]", () => {
    const messages = [
      makeMessage({ id: "bad", payload: { type: "image", mediaId: BAD_ID, caption: "坏图的说明" } }),
      makeMessage({ id: "good", payload: { type: "image", mediaId: IMG_A_ID } }),
      makeMessage({ id: "noimg", payload: { type: "image" } }),
      makeMessage({ id: "nostk", payload: { type: "sticker" } }),
    ];
    const conversation = makeConversation();
    const plan = buildExportPlan(conversation, messages, { now: FIXED_NOW });
    const badSpec = plan.assets.find((spec) => spec.mediaId === BAD_ID)!;
    const assets = loadedAll(plan, { failKeys: new Set([badSpec.key]) });
    const md = renderMarkdown(conversation, plan, { mode: "relative", assets });
    expect(md).toContain("[图片加载失败：第 1 条消息的图片，媒体 aaaaaaaaaaaa…]");
    expect(md).not.toContain("assets/image-01.png");
    expect(md).toContain("![图片](assets/image-02.png)");
    expect(md).toContain("坏图的说明");
    expect(md).toContain("[图片]\n");
    expect(md).toContain("[表情包]\n");
  });

  it("链接卡片缩略图加载失败时显式占位，卡片其余字段仍保留", () => {
    const conversation = makeConversation();
    const plan = buildExportPlan(conversation, [richMessages()[1]!], { now: FIXED_NOW });
    const thumb = plan.assets.find((spec) => spec.role === "link-thumb")!;
    const assets = loadedAll(plan, { failKeys: new Set([thumb.key]) });
    const md = renderMarkdown(conversation, plan, { mode: "relative", assets });
    expect(md).toContain("[测试视频](<https://www.bilibili.com/video/BV1xx?x=1>)");
    expect(md).toContain("[缩略图加载失败：第 1 条消息的链接卡片]");
    expect(md).not.toContain("assets/link-01.webp");
  });
});

describe("导出文件名与纯函数", () => {
  it("清洗文件名并生成各格式默认名", () => {
    expect(safeExportBaseName('a/b:c*?"<>|')).toBe("a b c");
    expect(safeExportBaseName("  .. ")).toBe("聊天");
    expect(safeExportBaseName("")).toBe("聊天");
    expect(safeExportBaseName(undefined)).toBe("聊天");
    expect(exportArtifactName("zip", makeConversation("测试:会话"))).toBe("测试 会话-聊天记录.zip");
    expect(exportArtifactName("markdown", makeConversation("会话"))).toBe("会话-聊天记录.md");
    expect(exportArtifactName("image", makeConversation("会话"))).toBe("会话-聊天记录.png");
    expect(exportArtifactMime("zip")).toContain("zip");
    expect(exportArtifactMime("markdown")).toContain("markdown");
    expect(exportArtifactMime("image")).toBe("image/png");
  });

  it("按注入的 now 生成今天/昨天/日期分组", () => {
    const plan = buildExportPlan(makeConversation(), [
      makeMessage({ id: "old", ts: OLD_TS, payload: { type: "text", text: "更早" } }),
      makeMessage({ id: "y", ts: DAY0_TS, payload: { type: "text", text: "昨天" } }),
      makeMessage({ id: "t", ts: DAY1_TS, payload: { type: "text", text: "今天" } }),
    ], { now: FIXED_NOW });
    const md = renderMarkdown(makeConversation(), plan, { mode: "relative", assets: new Map() });
    expect(md.indexOf("## 2026年12月31日")).toBeLessThan(md.indexOf("## 昨天"));
    expect(md.indexOf("## 昨天")).toBeLessThan(md.indexOf("## 今天"));
  });
});
