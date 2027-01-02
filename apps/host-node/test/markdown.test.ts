import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { looksLikeMarkdown } from "../src/markdown.js";

const vectors = JSON.parse(
  readFileSync(new URL("../../android-kotlin/app/src/test/resources/markdown-detection-vectors.json", import.meta.url), "utf8"),
) as { cases: Array<{ name: string; text: string; expected: boolean }> };

describe("looksLikeMarkdown（桌面 / 插件 / Android 共用向量）", () => {
  for (const item of vectors.cases) {
    it(`${item.expected ? "识别" : "不识别"}：${item.name}`, () => {
      expect(looksLikeMarkdown(item.text), JSON.stringify(item.text)).toBe(item.expected);
    });
  }
});
