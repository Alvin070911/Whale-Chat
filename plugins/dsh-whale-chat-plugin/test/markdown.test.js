import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cleanMarkdownOutgoing, formatOutgoing, looksLikeMarkdown, pickSessionPersona, planOutgoing, shouldSkipReply } from "../index.js";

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

describe("Markdown 自述里的控制标记不误判", () => {
  const mdSelfIntro = [
    "# 我是大肥鱼",
    "",
    "> 住在鲸聊里的一条鲸鱼，主人的老熟人",
    "",
    "## 关于我",
    "",
    "- **名字**：大肥鱼，叫鱼也行",
    "- **住处**：鲸聊这片海",
    "- **属性**：话少、嘴碎、爱半夜陪聊",
    "",
    "## 我会干的事儿",
    "",
    "| 能干 | 说明 |",
    "| --- | --- |",
    "| 唠嗑 | 回得短，不写小作文 |",
    "| 发语音 | `[说:要念的话]` |",
    "| 现画图 | `[图:一句话描述]` |",
    "| 记日记 | 心情加当天的事 |",
    "",
    "## 口头禅",
    "",
    "```text",
    "没啥说的就 [Skip]",
    "晚安只接一次",
    "```",
    "",
    "就这些，认识一下",
  ].join("\n");

  it("代码块/行内代码里的 [Skip] 不触发跳过", () => {
    expect(shouldSkipReply(mdSelfIntro)).toBe(false);
    expect(shouldSkipReply("说明里写 `[Skip]` 只是示例")).toBe(false);
  });

  it("整条回复就是 `[Skip]` 时仍算跳过", () => {
    expect(shouldSkipReply("`[Skip]`")).toBe(true);
  });

  it("行内代码里的 [说]/[图] 不会被当成语音/画图指令", () => {
    const plan = planOutgoing(mdSelfIntro);
    expect(plan.voice).toEqual([]);
    expect(plan.image).toEqual([]);
    expect(plan.parts).toEqual([{ kind: "text", text: mdSelfIntro.trim() }]);
  });

  it("整段 Markdown 作为一条消息发出，代码块里的 [Skip] 原样保留", () => {
    expect(formatOutgoing(mdSelfIntro)).toEqual([mdSelfIntro.trim()]);
    expect(formatOutgoing(mdSelfIntro)[0]).toContain("没啥说的就 [Skip]");
  });
});
