import { describe, expect, it } from "vitest";
import { formatLinkOutgoing, formatOutgoing, hasUrl } from "../index.js";

describe("发送格式（对齐《NapCat 拟人化》的硬规则）", () => {
  it("Markdown 回复整段保留（不拆条、不抹标记）", () => {
    expect(formatOutgoing("**今天**真热\n# 标题\n> 引用")).toEqual(["**今天**真热\n# 标题\n> 引用"]);
    const table = "| 方案 | 耗时 |\n| --- | --- |\n| A | 5 分钟 |";
    expect(formatOutgoing(table)).toEqual([table]);
    const code = "先跑这个：\n```js\nconsole.log(1)\n```";
    expect(formatOutgoing(code)).toEqual([code]);
  });

  it("Markdown 回复整段一条，不受 maxBubbles / maxChars 拆条影响", () => {
    const text = "## 步骤\n\n- 第一步\n- 第二步";
    expect(formatOutgoing(text, { maxBubbles: 1, maxChars: 10 })).toEqual([text]);
    expect(formatOutgoing("  \n" + text + "\n  ")).toEqual([text]);
  });

  it("普通闲聊仍抹掉零星 Markdown 标记", () => {
    expect(formatOutgoing("**今天**真热")).toEqual(["今天真热"]);
  });

  it("抹掉星号动作和括号旁白", () => {
    expect(formatOutgoing("*摇头* 不行\n（小声）算了")).toEqual(["不行", "算了"]);
  });

  it("去掉句尾句号", () => {
    expect(formatOutgoing("行吧。")).toEqual(["行吧"]);
  });

  it("按行拆条，一轮不超过 maxBubbles", () => {
    const result = formatOutgoing("一\n二\n三\n四", { maxBubbles: 3 });
    expect(result.length).toBe(3);
    // 并条也不留空格
    expect(result[2]).toBe("三四");
  });

  it("一条里有空格就分成两条气泡", () => {
    expect(formatOutgoing("前半句 后半句", { maxBubbles: 4 })).toEqual(["前半句", "后半句"]);
  });

  it("气泡中间不留空格", () => {
    for (const bubble of formatOutgoing("a b c d e", { maxBubbles: 2 })) {
      expect(bubble.includes(" ")).toBe(false);
    }
  });

  it("太长的行在句读处切开", () => {
    const result = formatOutgoing("今天好热啊真的热死了。空调续命中。晚上吃啥呢", {
      maxBubbles: 4,
      maxChars: 12,
    });
    expect(result.length).toBeGreaterThan(1);
    expect(result.every((line) => line.length <= 12)).toBe(true);
  });

  it("单条编号句清掉标记；多条编号列表按 Markdown 保留", () => {
    expect(formatOutgoing("1. 多喝水", { maxBubbles: 4 })).toEqual(["多喝水"]);
    expect(formatOutgoing("1. 多喝水\n2. 早点睡", { maxBubbles: 4 })).toEqual(["1. 多喝水\n2. 早点睡"]);
  });

  it("空内容返回空数组", () => {
    expect(formatOutgoing("   \n  ")).toEqual([]);
  });
});

describe("带网址的回复（链接消息）", () => {
  it("识别网址/裸域名，不把版本号当网址", () => {
    expect(hasUrl("看 https://example.com/a")).toBe(true);
    expect(hasUrl("看 example.com/a")).toBe(true);
    expect(hasUrl("看 www.bilibili.com/video/BV1xx")).toBe(true);
    expect(hasUrl("版本 1.2.0 发布了")).toBe(false);
    expect(hasUrl("你好呀")).toBe(false);
  });

  it("整段不拆条；文字-URL-文字留在同一条；markdown 链接保留 URL", () => {
    expect(formatLinkOutgoing("看看这个 https://example.com/a 挺有意思")).toBe("看看这个 https://example.com/a 挺有意思");
    expect(formatLinkOutgoing("**推荐** [示例文章](https://example.com/a) 很好")).toBe("推荐 示例文章 https://example.com/a 很好");
    expect(formatLinkOutgoing("（笑）看 https://example.com/a")).toBe("看 https://example.com/a");
    expect(formatLinkOutgoing("看 https://example.com/a，笑死")).toBe("看 https://example.com/a，笑死");
    expect(formatLinkOutgoing("链接在（https://example.com/a）里")).toContain("https://example.com/a");
  });

  it("普通 formatOutgoing 也保留 markdown 链接里的 URL", () => {
    expect(formatOutgoing("[示例](https://example.com/a)", { maxBubbles: 4 })).toEqual(["示例", "https://example.com/a"]);
  });
});
