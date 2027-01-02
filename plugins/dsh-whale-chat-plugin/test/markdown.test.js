import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cleanMarkdownOutgoing, looksLikeMarkdown, pickSessionPersona } from "../index.js";

const vectors = JSON.parse(
  readFileSync(
    new URL("../../../apps/android-kotlin/app/src/test/resources/markdown-detection-vectors.json", import.meta.url),
    "utf8",
  ),
);

describe("looksLikeMarkdown（桌面 / 主机 / Android 共用向量）", () => {
  for (const item of vectors.cases) {
    it(`${item.expected ? "识别" : "不识别"}：${item.name}`, () => {
      expect(looksLikeMarkdown(item.text), JSON.stringify(item.text)).toBe(item.expected);
    });
  }
});

describe("默认人格提示支持 Markdown", () => {
  it("不再禁止 Markdown，明确只用于步骤/对比/数据/代码等排版", () => {
    const persona = pickSessionPersona("", "", "");
    expect(persona).toContain("步骤");
    expect(persona).toContain("Markdown");
    expect(persona).not.toContain("不用 Markdown，不列点");
  });
});

describe("cleanMarkdownOutgoing", () => {
  it("只统一换行和去掉首尾空白，保留内部排版", () => {
    expect(cleanMarkdownOutgoing("\r\n  # 标题\r\n\r\n- 一\r\n- 二  \r\n")).toBe("# 标题\n\n- 一\n- 二");
  });

  it("去掉首尾整行动作，保留表格里的括号等内容", () => {
    expect(cleanMarkdownOutgoing("（认真）\n# 标题\n\n- 一\n- 二\n*点头*")) .toBe("# 标题\n\n- 一\n- 二");
    const table = "| 金额（元） | 数量 |\n| --- | --- |\n| 1 | 2 |";
    expect(cleanMarkdownOutgoing(table)).toBe(table);
  });

  it("空内容返回空串", () => {
    expect(cleanMarkdownOutgoing("   \n  ")).toBe("");
    expect(cleanMarkdownOutgoing(null)).toBe("");
  });
});
