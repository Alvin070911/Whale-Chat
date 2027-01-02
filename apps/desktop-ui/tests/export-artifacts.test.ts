import { describe, expect, it, vi } from "vitest";
import { ExportError, buildExportArtifacts, type BuildExportOptions, type ExportImageRenderer } from "../src/export";
import { buildExportPlan } from "../src/export-model";
import { readZipEntries } from "./helpers/zip-reader";
import { FIXED_NOW, DAY1_LATE_TS, DAY1_TS, gifBytes, makeConversation, makeMessage, mediaIdOf, pngBytes, webpBytes, wstkBytes } from "./helpers/export-fixtures";
import type { WhaleMessage } from "../src/types";

const IMG = pngBytes(41);
const STICKER_INNER = pngBytes(42);
const STICKER_RAW = wstkBytes(STICKER_INNER);
const THUMB = webpBytes(43);
const FAVICON = gifBytes(44);
const AVATAR = pngBytes(45);
const IMG_ID = mediaIdOf(IMG);
const STICKER_ID = mediaIdOf(STICKER_RAW);
const THUMB_ID = mediaIdOf(THUMB);
const FAVICON_ID = mediaIdOf(FAVICON);
const AVATAR_ID = mediaIdOf(AVATAR);
const BAD_ID = "c".repeat(64);
const FAKE_PNG = pngBytes(99);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function richMessages(): WhaleMessage[] {
  return [
    makeMessage({ id: "t1", sender: "pc", ts: DAY1_TS, seq: 1, payload: { type: "text", text: "你好" } }),
    makeMessage({
      id: "l1",
      sender: "dsh",
      ts: DAY1_LATE_TS,
      seq: 2,
      payload: {
        type: "text",
        text: "看 https://example.com/a 完",
        segments: [
          { type: "text", text: "看 " },
          {
            type: "link",
            card: {
              url: "https://example.com/a",
              domain: "example.com",
              siteName: "示例站",
              title: "示例文章",
              description: "文章描述",
              imageMediaId: THUMB_ID,
              faviconMediaId: FAVICON_ID,
              avatarMediaId: AVATAR_ID,
            },
          },
          { type: "text", text: " 完" },
        ],
      },
    }),
    makeMessage({ id: "i1", sender: "mobile", ts: DAY1_LATE_TS + 60000, seq: 3, payload: { type: "image", mediaId: IMG_ID, caption: "图注" } }),
    makeMessage({ id: "s1", sender: "pc", ts: DAY1_LATE_TS + 120000, seq: 4, payload: { type: "sticker", mediaId: STICKER_ID } }),
  ];
}

function baseFiles(): Map<string, Uint8Array> {
  return new Map([
    [IMG_ID, IMG],
    [STICKER_ID, STICKER_RAW],
    [THUMB_ID, THUMB],
    [FAVICON_ID, FAVICON],
    [AVATAR_ID, AVATAR],
  ]);
}

function makeLoader(fail: Set<string> = new Set()) {
  const files = baseFiles();
  return vi.fn(async (mediaId: string) => {
    if (fail.has(mediaId)) throw new Error("模拟读取失败");
    const bytes = files.get(mediaId);
    if (!bytes) throw new Error("媒体不存在（模拟）");
    return bytes;
  });
}

function fakeRenderer(calls?: { plan: unknown; assets: unknown }[]): ExportImageRenderer {
  return vi.fn(async (_conversation, plan, assets) => {
    calls?.push({ plan, assets });
    return { bytes: FAKE_PNG, failures: [] };
  });
}

function build(overrides: Partial<BuildExportOptions> = {}) {
  return buildExportArtifacts({
    conversation: makeConversation(),
    messages: richMessages(),
    formats: ["zip", "markdown", "image"],
    loadMedia: makeLoader(),
    now: FIXED_NOW,
    renderImage: fakeRenderer(),
    ...overrides,
  });
}

function zipEntries(result: Awaited<ReturnType<typeof buildExportArtifacts>>) {
  const zip = result.artifacts.find((item) => item.format === "zip");
  expect(zip).toBeTruthy();
  return readZipEntries(zip!.data);
}

describe("导出编排：多格式任意组合", () => {
  it("ZIP + Markdown + 长图一起导出：ZIP 结构完整、Markdown 内嵌、长图共用", async () => {
    const load = makeLoader();
    const calls: { plan: unknown; assets: unknown }[] = [];
    const render = fakeRenderer(calls);
    const result = await build({ formats: ["image", "zip", "markdown"], loadMedia: load, renderImage: render });
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.artifacts.map((item) => item.format)).toEqual(["zip", "markdown", "image"]);
    expect(result.artifacts.map((item) => item.name)).toEqual([
      "测试会话-聊天记录.zip",
      "测试会话-聊天记录.md",
      "测试会话-聊天记录.png",
    ]);
    expect(result.stats).toMatchObject({ messages: 4, failedAssets: 0 });
    expect(render).toHaveBeenCalledTimes(1);
    expect(calls[0]!.plan).toMatchObject({ messageCount: 4, title: "测试会话" });
    expect(load).toHaveBeenCalledTimes(5);

    const entries = zipEntries(result);
    const names = entries.map((entry) => entry.name);
    expect(names.slice(0, 3)).toEqual(["聊天记录.md", "聊天记录长图.png", "assets/"]);
    expect(names.slice(3)).toEqual([
      "assets/image-01.png",
      "assets/link-01.webp",
      "assets/link-avatar-01.png",
      "assets/link-favicon-01.gif",
      "assets/sticker-01.png",
    ]);
    const byName = new Map(entries.map((entry) => [entry.name, entry.data]));
    const zipMd = decoder.decode(byName.get("聊天记录.md"));
    expect(zipMd).toContain("![图片](assets/image-01.png)");
    expect(zipMd).toContain("图注");
    expect(zipMd).toContain("[![缩略图](assets/link-01.webp)](<https://example.com/a>)");
    expect(zipMd).toContain("![表情包](assets/sticker-01.png)");
    expect(zipMd).toContain("[示例文章](<https://example.com/a>)");
    expect(zipMd).toContain("文章描述");
    expect(zipMd).not.toContain("data:image/");
    expect(zipMd).not.toContain("[图片加载失败");
    // Markdown 引用的每个 assets 路径都必须在 ZIP 中
    const referenced = Array.from(zipMd.matchAll(/\]\((assets\/[^)]+)\)/g)).map((match) => match[1]!);
    expect(referenced.length).toBeGreaterThan(0);
    for (const path of referenced) expect(names).toContain(path);
    expect(Array.from(byName.get("聊天记录长图.png")!)).toEqual(Array.from(FAKE_PNG));
    expect(Array.from(byName.get("assets/image-01.png")!)).toEqual(Array.from(IMG));
    expect(Array.from(byName.get("assets/sticker-01.png")!)).toEqual(Array.from(STICKER_INNER));
    expect(Array.from(byName.get("assets/link-01.webp")!)).toEqual(Array.from(THUMB));

    const embedded = result.artifacts.find((item) => item.format === "markdown")!;
    const md = decoder.decode(embedded.data);
    expect(md).toContain("图片与链接卡片缩略图已内嵌");
    expect(md).toContain("![图片](data:image/png;base64,");
    expect(md).toContain("[![缩略图](data:image/webp;base64,");
    expect(md).not.toMatch(/\]\(assets\//);
    expect(md).toContain("[示例文章](<https://example.com/a>)");
    const image = result.artifacts.find((item) => item.format === "image")!;
    expect(image.mime).toBe("image/png");
    expect(Array.from(image.data)).toEqual(Array.from(FAKE_PNG));
  });

  it("只选 Markdown：不调用长图渲染，也不读取链接卡片图标/头像", async () => {
    const load = makeLoader();
    const render = vi.fn(async () => { throw new Error("不应调用"); });
    const result = await build({ formats: ["markdown"], loadMedia: load, renderImage: render as unknown as ExportImageRenderer });
    expect(result.errors).toEqual([]);
    expect(result.artifacts.map((item) => item.format)).toEqual(["markdown"]);
    expect(render).not.toHaveBeenCalled();
    expect(load.mock.calls.map((call) => call[0]).sort()).toEqual([IMG_ID, STICKER_ID, THUMB_ID].sort());
    const md = decoder.decode(result.artifacts[0]!.data);
    expect(md).toContain("data:image/png;base64,");
    expect(md).toContain("data:image/webp;base64,");
    expect(md).not.toContain("data:image/gif;base64,");
  });

  it("只选长图：读取全部卡片资源并只产出 PNG；只选 ZIP：包含 Markdown/长图/assets", async () => {
    const load = makeLoader();
    const render = fakeRenderer();
    const onlyImage = await build({ formats: ["image"], loadMedia: load, renderImage: render });
    expect(onlyImage.errors).toEqual([]);
    expect(onlyImage.artifacts.map((item) => item.format)).toEqual(["image"]);
    expect(onlyImage.artifacts[0]!.name).toBe("测试会话-聊天记录.png");
    expect(load).toHaveBeenCalledTimes(5);
    expect(render).toHaveBeenCalledTimes(1);

    const load2 = makeLoader();
    const onlyZip = await build({ formats: ["zip"], loadMedia: load2, renderImage: fakeRenderer() });
    expect(onlyZip.errors).toEqual([]);
    expect(onlyZip.artifacts.map((item) => item.format)).toEqual(["zip"]);
    const names = zipEntries(onlyZip).map((entry) => entry.name);
    expect(names).toContain("聊天记录.md");
    expect(names).toContain("聊天记录长图.png");
    expect(names).toContain("assets/");
    expect(names).toContain("assets/link-favicon-01.gif");
    expect(load2).toHaveBeenCalledTimes(5);
  });

  it("空会话也能导出：ZIP 含 md/长图/assets/，Markdown 共 0 条", async () => {
    const load = makeLoader();
    const result = await build({ messages: [], formats: ["zip", "markdown"], loadMedia: load, renderImage: fakeRenderer() });
    expect(result.errors).toEqual([]);
    expect(result.artifacts.map((item) => item.format)).toEqual(["zip", "markdown"]);
    expect(load).not.toHaveBeenCalled();
    const names = zipEntries(result).map((entry) => entry.name);
    expect(names).toEqual(["聊天记录.md", "聊天记录长图.png", "assets/"]);
    const md = decoder.decode(result.artifacts.find((item) => item.format === "markdown")!.data);
    expect(md).toContain("共 0 条消息");
  });
});

describe("导出错误处理与定位", () => {
  it("单张图片读取失败只占位并给 warning；其余格式仍成功，ZIP 不引用缺失资源", async () => {
    const messages = [
      makeMessage({ id: "good", ts: DAY1_TS, seq: 1, payload: { type: "image", mediaId: IMG_ID } }),
      makeMessage({ id: "bad", ts: DAY1_LATE_TS, seq: 2, payload: { type: "image", mediaId: BAD_ID } }),
    ];
    const result = await build({ messages, loadMedia: makeLoader(new Set([BAD_ID])), formats: ["zip", "markdown", "image"], renderImage: fakeRenderer() });
    expect(result.errors).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ mediaId: BAD_ID, messageNumber: 2, label: "第 2 条消息的图片" });
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("第 2 条消息的图片");
    expect(result.warnings[0]).toContain("模拟读取失败");
    expect(result.artifacts.map((item) => item.format)).toEqual(["zip", "markdown", "image"]);
    const entries = zipEntries(result);
    const names = entries.map((entry) => entry.name);
    expect(names).toContain("assets/image-01.png");
    expect(names.some((name) => name.includes("image-02"))).toBe(false);
    const zipMd = decoder.decode(entries.find((entry) => entry.name === "聊天记录.md")!.data);
    expect(zipMd).toContain("![图片](assets/image-01.png)");
    expect(zipMd).toContain("[图片加载失败：第 2 条消息的图片，媒体 cccccccccccc…]");
    expect(zipMd).not.toContain("assets/image-02");
    const md = decoder.decode(result.artifacts.find((item) => item.format === "markdown")!.data);
    expect(md).toContain("![图片](data:image/png;base64,");
    expect(md).toContain("[图片加载失败：第 2 条消息的图片，媒体 cccccccccccc…]");
  });

  it("长图失败不影响单独 Markdown；ZIP 因缺长图失败并给可定位错误", async () => {
    const render = vi.fn(async () => { throw new ExportError("长图高度约 61000 像素，超过浏览器画布上限（约 30000 像素）", "render"); });
    const result = await build({ renderImage: render as unknown as ExportImageRenderer });
    expect(result.artifacts.map((item) => item.format)).toEqual(["markdown"]);
    expect(result.warnings).toEqual([]);
    const zipError = result.errors.find((item) => item.format === "zip")!;
    expect(zipError.message).toContain("生成 ZIP 失败：长图未生成");
    expect(zipError.message).toContain("61000");
    const imageError = result.errors.find((item) => item.format === "image")!;
    expect(imageError.message).toContain("生成长图失败");
    expect(imageError.message).toContain("61000");
    expect(result.errors.some((item) => item.format === "markdown")).toBe(false);
  });

  it("单独 Markdown 内嵌后超限时只报 Markdown 错误，ZIP 仍可成功", async () => {
    const result = await build({ formats: ["zip", "markdown"], limits: { maxEmbeddedBytes: 10 } });
    expect(result.artifacts.map((item) => item.format)).toEqual(["zip"]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.format).toBe("markdown");
    expect(result.errors[0]!.message).toContain("单独 Markdown 内嵌图片后约");
    expect(result.errors[0]!.message).toContain("超过上限");
    expect(result.errors[0]!.message).toContain("ZIP");
  });

  it("资源总数超限时所有所选格式都返回带原因的错误", async () => {
    const result = await build({ formats: ["zip", "markdown", "image"], limits: { maxAssets: 1 } });
    expect(result.artifacts).toEqual([]);
    expect(result.errors.map((item) => item.format)).toEqual(["zip", "markdown", "image"]);
    for (const error of result.errors) {
      expect(error.message).toContain("读取导出资源失败");
      expect(error.message).toContain("超过单次导出上限 1");
    }
  });

  it("未选择格式时给出明确错误", async () => {
    const result = await build({ formats: [] });
    expect(result.artifacts).toEqual([]);
    expect(result.errors[0]!.message).toContain("至少选择一种导出格式");
  });

  it("长图解码失败由渲染器回报 warning，不覆盖资源已读取成功的事实", async () => {
    const plan = buildExportPlan(makeConversation(), richMessages(), { now: FIXED_NOW });
    const imageSpec = plan.assets.find((spec) => spec.role === "message-image")!;
    const render = vi.fn(async () => ({
      bytes: FAKE_PNG,
      failures: [{ key: imageSpec.key, label: imageSpec.label, reason: "图片解码失败（文件可能损坏）" }],
    }));
    const result = await build({ renderImage: render as unknown as ExportImageRenderer });
    expect(result.errors).toEqual([]);
    expect(result.failures).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("长图渲染失败");
    expect(result.warnings[0]).toContain("图片解码失败");
    expect(result.artifacts.map((item) => item.format)).toEqual(["zip", "markdown", "image"]);
  });
});
