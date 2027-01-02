import { describe, expect, it } from "vitest";
import { ExportError } from "../src/export-model";
import { fitImageBox, fitLongImageScale, renderLongImage } from "../src/export-image";
import { buildExportPlan } from "../src/export-model";
import { makeConversation, makeMessage, pngBytes, mediaIdOf } from "./helpers/export-fixtures";

describe("长图纯函数与边界", () => {
  it("按画布上限自动降采样；超过最小缩放时给出可定位错误", () => {
    expect(fitLongImageScale(760, 10000)).toBe(2);
    expect(fitLongImageScale(760, 20000)).toBe(1.5);
    expect(fitLongImageScale(760, 50000)).toBe(0.6);
    expect(fitLongImageScale(760, 59000)).toBe(0.5);
    try {
      fitLongImageScale(760, 61000);
      throw new Error("should throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ExportError);
      expect((error as ExportError).code).toBe("render");
      expect((error as Error).message).toContain("长图高度约 61000 像素");
      expect((error as Error).message).toContain("ZIP / Markdown");
    }
    expect(fitLongImageScale(760, 1000, { maxPixels: 1_000_000 })).toBe(1.14);
    expect(() => fitLongImageScale(0, 100)).toThrow(/长图尺寸无效/);
  });

  it("图片框沿用旧策略：宽不超过 260，高按比例夹在 90–220", () => {
    expect(fitImageBox(1000, 500)).toEqual({ width: 260, height: 130 });
    expect(fitImageBox(1000, 2000)).toEqual({ width: 260, height: 220 });
    expect(fitImageBox(1000, 100)).toEqual({ width: 260, height: 90 });
    expect(fitImageBox(0, 0)).toEqual({ width: 260, height: 182 });
    expect(fitImageBox(1000, 500, 200)).toEqual({ width: 200, height: 100 });
  });

  it("没有 DOM/Canvas 的环境给出明确错误而不是静默空图", async () => {
    const image = pngBytes(71);
    const id = mediaIdOf(image);
    const plan = buildExportPlan(makeConversation(), [
      makeMessage({ id: "i", payload: { type: "image", mediaId: id } }),
    ], { now: 1_800_000_000_000 });
    const assets = new Map([
      [plan.assets[0]!.key, { spec: plan.assets[0]!, ok: true, mime: "image/png", data: image, path: "assets/image-01.png" }],
    ]);
    await expect(renderLongImage(makeConversation(), plan, assets)).rejects.toThrow(/当前环境不支持 Canvas 绘图/);
  });
});
