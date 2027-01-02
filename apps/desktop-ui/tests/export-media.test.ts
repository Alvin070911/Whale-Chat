import { describe, expect, it, vi } from "vitest";
import { ExportError, buildExportPlan, type ExportPlan, type LoadedExportAsset } from "../src/export-model";
import { decodeExportMedia, extensionForMime, loadExportMedia, sniffImageMime } from "../src/export-media";
import { makeConversation, makeMessage, mediaIdOf, gifBytes, pngBytes, webpBytes, wstkBytes } from "./helpers/export-fixtures";

const IMG_A = pngBytes(21);
const STICKER_INNER = pngBytes(22);
const STICKER_RAW = wstkBytes(STICKER_INNER);
const THUMB = webpBytes(23);
const FAVICON = gifBytes(24);
const AVATAR = pngBytes(25);
const IMG_A_ID = mediaIdOf(IMG_A);
const STICKER_ID = mediaIdOf(STICKER_RAW);
const THUMB_ID = mediaIdOf(THUMB);
const FAVICON_ID = mediaIdOf(FAVICON);
const AVATAR_ID = mediaIdOf(AVATAR);
const MISSING_ID = "b".repeat(64);

function planWithAssets(): ExportPlan {
  return buildExportPlan(makeConversation(), [
    makeMessage({ id: "m1", payload: { type: "image", mediaId: IMG_A_ID } }),
    makeMessage({ id: "m2", payload: { type: "image", mediaId: MISSING_ID } }),
    makeMessage({ id: "m3", payload: { type: "sticker", mediaId: STICKER_ID } }),
    makeMessage({
      id: "m4",
      payload: {
        type: "text",
        text: "https://example.com",
        segments: [{ type: "link", card: { url: "https://example.com", domain: "example.com", title: "示例", imageMediaId: IMG_A_ID, faviconMediaId: FAVICON_ID, avatarMediaId: AVATAR_ID } }],
      },
    }),
  ], { now: Date.UTC(2027, 0, 2, 12, 0, 0) });
}

function loader() {
  const files = new Map<string, Uint8Array>([
    [IMG_A_ID, IMG_A],
    [STICKER_ID, STICKER_RAW],
    [FAVICON_ID, FAVICON],
    [AVATAR_ID, AVATAR],
  ]);
  return vi.fn(async (mediaId: string) => {
    const bytes = files.get(mediaId);
    if (!bytes) throw new Error("读取失败（模拟）");
    return bytes;
  });
}

describe("媒体识别与解码", () => {
  it("按文件头识别支持的图片格式", () => {
    expect(sniffImageMime(pngBytes())).toBe("image/png");
    expect(sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImageMime(gifBytes())).toBe("image/gif");
    expect(sniffImageMime(webpBytes())).toBe("image/webp");
    expect(sniffImageMime(new Uint8Array([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]))).toBe("image/avif");
    expect(sniffImageMime(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]))).toBeNull();
    expect(extensionForMime("image/jpeg")).toBe("jpg");
    expect(extensionForMime("image/png")).toBe("png");
    expect(extensionForMime("application/octet-stream")).toBe("bin");
  });

  it("解开 .wstk 表情包并返回内层图片；损坏容器/非图片有可读错误", () => {
    const decoded = decodeExportMedia(STICKER_RAW);
    expect(decoded.mime).toBe("image/png");
    expect(Array.from(decoded.data)).toEqual(Array.from(STICKER_INNER));
    expect(() => decodeExportMedia(new Uint8Array([0x57, 0x53, 0x54, 0x4b, 1, 0, 1]))).toThrow(/WSTK/);
    expect(() => decodeExportMedia(new Uint8Array([1, 2, 3, 4, 5]))).toThrow(/不是可显示的图片格式/);
    const plain = decodeExportMedia(gifBytes());
    expect(plain.mime).toBe("image/gif");
  });
});

describe("导出资源加载", () => {
  it("读取、解包并按真实 MIME 命名；失败单张不拖垮其余资源；同 mediaId 只读一次", async () => {
    const plan = planWithAssets();
    const load = loader();
    const result = await loadExportMedia(plan, load);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ mediaId: MISSING_ID, messageNumber: 2, label: "第 2 条消息的图片" });
    expect(result.failures[0]!.reason).toContain("读取失败（模拟）");
    expect(result.loadedCount).toBe(5);
    const byRole = new Map(plan.assets.map((spec) => [spec.role, result.assets.get(spec.key)!]));
    const goodImage = plan.assets.find((spec) => spec.role === "message-image" && spec.mediaId === IMG_A_ID)!;
    expect(result.assets.get(goodImage.key)!.path).toBe("assets/image-01.png");
    expect(byRole.get("message-sticker")!.path).toBe("assets/sticker-01.png");
    expect(Array.from(byRole.get("message-sticker")!.data!)).toEqual(Array.from(STICKER_INNER));
    expect(byRole.get("link-thumb")!.path).toBe("assets/link-01.png");
    expect(byRole.get("link-favicon")!.path).toBe("assets/link-favicon-01.gif");
    expect(byRole.get("link-avatar")!.path).toBe("assets/link-avatar-01.png");
    expect(byRole.get("link-thumb")!.data).toBe(result.assets.get(goodImage.key)!.data);
    expect(load).toHaveBeenCalledTimes(5);
    // 第 2 条消息的坏图在 assets 中保留失败状态、没有 path
    const failed = Array.from(result.assets.values()).find((asset) => !asset.ok)!;
    expect(failed.path).toBeUndefined();
    expect(failed.spec.mediaId).toBe(MISSING_ID);
    expect(result.totalBytes).toBe(IMG_A.byteLength + STICKER_RAW.byteLength + FAVICON.byteLength + AVATAR.byteLength);
  });

  it("单独 Markdown 只加载消息图片/表情包/卡片缩略图，不读卡片图标和头像", async () => {
    const plan = planWithAssets();
    const load = loader();
    const result = await loadExportMedia(plan, load, {
      onlyRoles: new Set(["message-image", "message-sticker", "link-thumb"]),
    });
    expect(load).toHaveBeenCalledTimes(3); // IMG_A（消息图与缩略图复用）+ STICKER + 坏图 MISSING
    expect(result.failures.map((item) => item.messageNumber)).toContain(2);
    const roles = Array.from(result.assets.values()).map((asset) => asset.spec.role);
    expect(roles).toContain("link-thumb");
    expect(roles).not.toContain("link-favicon");
    expect(roles).not.toContain("link-avatar");
  });

  it("媒体 ID 非法时不调用读取器，记为可定位失败", async () => {
    const plan = buildExportPlan(makeConversation(), [
      makeMessage({ id: "bad", payload: { type: "image", mediaId: "../etc/passwd" } }),
    ], { now: Date.UTC(2027, 0, 2, 12, 0, 0) });
    const load = vi.fn(async () => pngBytes());
    const result = await loadExportMedia(plan, load);
    expect(load).not.toHaveBeenCalled();
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]!.reason).toContain("媒体 ID 无效");
  });

  it("单张超限记为失败；资源总数/总量超限整体给出明确错误", async () => {
    const plan = planWithAssets();
    const tooBig = await loadExportMedia(plan, loader(), { limits: { maxAssetBytes: 8 } });
    expect(tooBig.failures.length).toBeGreaterThan(0);
    const sizeFailures = tooBig.failures.filter((item) => item.mediaId !== MISSING_ID);
    expect(sizeFailures.length).toBeGreaterThan(0);
    expect(sizeFailures.every((item) => item.reason.includes("资源过大"))).toBe(true);
    expect(tooBig.loadedCount).toBe(0);

    const many = buildExportPlan(makeConversation(), [
      makeMessage({ id: "a", payload: { type: "image", mediaId: IMG_A_ID } }),
      makeMessage({ id: "b", payload: { type: "sticker", mediaId: STICKER_ID } }),
      makeMessage({ id: "c", payload: { type: "image", mediaId: MISSING_ID } }),
    ], { now: Date.UTC(2027, 0, 2, 12, 0, 0) });
    await expect(loadExportMedia(many, loader(), { limits: { maxAssets: 1 } })).rejects.toMatchObject({ code: "limit" });
    await expect(loadExportMedia(many, loader(), { limits: { maxTotalBytes: 20 } })).rejects.toThrow(/总大小超过上限/);
  });

  it("读取超时记为失败，错误带消息标签", async () => {
    const plan = buildExportPlan(makeConversation(), [
      makeMessage({ id: "slow", payload: { type: "image", mediaId: IMG_A_ID } }),
    ], { now: Date.UTC(2027, 0, 2, 12, 0, 0) });
    const never = vi.fn(() => new Promise<Uint8Array>(() => undefined));
    const result = await loadExportMedia(plan, never, { limits: { mediaTimeoutMs: 15 } });
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]!.reason).toContain("读取超时");
    expect(result.failures[0]!.reason).toContain("第 1 条消息的图片");
  });

  it("取消信号会中止并标记 aborted", async () => {
    const plan = planWithAssets();
    const controller = new AbortController();
    controller.abort();
    try {
      await loadExportMedia(plan, loader(), { signal: controller.signal });
      throw new Error("should reject");
    } catch (error) {
      expect(error).toBeInstanceOf(ExportError);
      expect((error as ExportError).code).toBe("aborted");
    }
  });
});
