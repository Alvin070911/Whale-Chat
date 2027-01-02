import { describe, expect, it } from "vitest";
import {
  MOMENT_FAILED_TEXT,
  MOMENT_POSTED_TEXT,
  autoMomentDbState,
  autoMomentPrompt,
  canAutoMoment,
  cleanMomentText,
  inQuietHours,
  momentIntent,
  momentRuleLine,
  parseMomentDirective,
} from "../index.js";

const now = new Date(2026, 11, 5, 12, 0, 0);
const at = (hour, minute = 0) => new Date(2026, 11, 5, hour, minute, 0).getTime();

describe("什么时候算明确让发说说", () => {
  it("发个说说 / 发条动态 / 写条说说 等都认", () => {
    for (const text of [
      "帮我发个说说",
      "发条动态吧",
      "写条说说",
      "发说说",
      "能发一条说说吗",
      "发个朋友圈",
      "来条动态",
      "帮我写一个说说呗",
    ]) {
      expect(momentIntent(text), text).toBe(true);
    }
  });

  it("普通聊天 / 提到旧说说都不算", () => {
    for (const text of ["今天好累", "你看看我的说说", "把这条说说删了", "在吗", ""]) {
      expect(momentIntent(text), text).toBe(false);
    }
  });
});

describe("模型写的 [说说] 指令", () => {
  it("前面的短回复 + 正文", () => {
    const parsed = parseMomentDirective("好呀\n[说说]\n今天和主人一起看了海，风很大但很开心。");
    expect(parsed).not.toBeNull();
    expect(parsed.before).toBe("好呀");
    expect(parsed.body).toBe("今天和主人一起看了海，风很大但很开心。");
  });

  it("行内写法：全角括号 / [说说:正文]", () => {
    expect(parseMomentDirective("【说说】今天天气不错。").body).toBe("今天天气不错。");
    expect(parseMomentDirective("[说说:今天天气不错。]").body).toBe("今天天气不错。");
  });

  it("没有指令返回 null；只有指令没有正文时 body 为空", () => {
    expect(parseMomentDirective("今天天气不错")).toBeNull();
    expect(parseMomentDirective("好呀\n[说说]").body).toBe("");
  });
});

describe("说说正文清洗", () => {
  it("去 Markdown、指令标记、包裹引号，保留换行", () => {
    const text = cleanMomentText("**今天天气真好**\n- 和主人聊了聊\n[说说]\n「心情不错」");
    expect(text).toBe("今天天气真好\n和主人聊了聊\n心情不错");
  });

  it("去 [图:…] / [表情:…] 标记和「大肥鱼：」前缀，不按空格拆句", () => {
    const text = cleanMomentText("大肥鱼：今天 风很大 [图:海边的落日] 但是很开心");
    expect(text).toBe("今天 风很大 但是很开心");
  });

  it("超长会截断，空白正文返回空", () => {
    expect(cleanMomentText("啊".repeat(300), 80)).toHaveLength(80);
    expect(cleanMomentText("  **  **  ")).toBe("");
  });
});

describe("自动发说说的 prompt", () => {
  it("带人格、带聊天记录、不调用工具、不要标记", () => {
    const prompt = autoMomentPrompt({
      persona: "你是大肥鱼，说话短。",
      excerpt: "主人：今天去看了海",
      now,
    });
    expect(prompt.startsWith("你是大肥鱼，说话短。")).toBe(true);
    expect(prompt).toContain("【自动发说说】");
    expect(prompt).toContain("不要调用任何工具");
    expect(prompt).toContain("今天去看了海");
    expect(prompt).toContain("2026-12-05 12:00");
    expect(prompt).toContain("20~80 字");
  });

  it("没有聊天记录也能写", () => {
    const prompt = autoMomentPrompt({ persona: "", excerpt: "", now });
    expect(prompt).toContain("此刻安静的心情");
    expect(prompt).not.toContain("最近和主人的聊天记录");
  });
});

describe("安静时段", () => {
  it("跨零点 23 → 7", () => {
    expect(inQuietHours(at(23, 30), 23, 7)).toBe(true);
    expect(inQuietHours(at(0, 30), 23, 7)).toBe(true);
    expect(inQuietHours(at(6, 59), 23, 7)).toBe(true);
    expect(inQuietHours(at(7, 0), 23, 7)).toBe(false);
    expect(inQuietHours(at(12, 0), 23, 7)).toBe(false);
    expect(inQuietHours(at(22, 59), 23, 7)).toBe(false);
  });

  it("不跨零点；开始和结束相同 = 不设安静时段", () => {
    expect(inQuietHours(at(13, 0), 13, 15)).toBe(true);
    expect(inQuietHours(at(15, 0), 13, 15)).toBe(false);
    expect(inQuietHours(at(3, 0), 0, 0)).toBe(false);
  });
});

describe("去重状态与自动发说说门控", () => {
  const moments = [
    { id: "m1", author: "pc", text: "我发的", createdAt: at(9) },
    { id: "m2", author: "dsh", text: "今天第一条", createdAt: at(10) },
    { id: "m3", author: "dsh", text: "今天第二条", createdAt: at(11) },
    { id: "m4", author: "dsh", text: "昨天的", createdAt: new Date(2026, 11, 4, 20, 0, 0).getTime() },
  ];

  it("只数 dsh 今天发的，并取最近一条时间（重启去重靠它）", () => {
    const state = autoMomentDbState(moments, at(12));
    expect(state.todayCount).toBe(2);
    expect(state.lastAt).toBe(at(11));
    expect(autoMomentDbState([], at(12))).toEqual({ todayCount: 0, lastAt: 0 });
  });

  const base = { maxPerDay: 1, minGapMs: 4 * 3600000, quietStart: 23, quietEnd: 7 };

  it("0 = 关闭", () => {
    expect(canAutoMoment({ todayCount: 0, lastAt: 0 }, at(12), { ...base, maxPerDay: 0 })).toBe(false);
  });

  it("每日上限", () => {
    expect(canAutoMoment({ todayCount: 0, lastAt: 0 }, at(12), base)).toBe(true);
    expect(canAutoMoment({ todayCount: 1, lastAt: 0 }, at(12), base)).toBe(false);
    expect(canAutoMoment({ todayCount: 1, lastAt: 0 }, at(12), { ...base, maxPerDay: 2 })).toBe(true);
  });

  it("最小间隔；上次失败也冷却", () => {
    const options = { ...base, maxPerDay: 2 };
    expect(canAutoMoment({ todayCount: 1, lastAt: at(10) }, at(12), options)).toBe(false);
    expect(canAutoMoment({ todayCount: 1, lastAt: at(7) }, at(12), options)).toBe(true);
    expect(canAutoMoment({ todayCount: 0, lastAt: 0, lastAttemptAt: at(11) }, at(12), options)).toBe(false);
  });

  it("安静时段不发", () => {
    expect(canAutoMoment({ todayCount: 0, lastAt: 0 }, at(23, 30), base)).toBe(false);
    expect(canAutoMoment({ todayCount: 0, lastAt: 0 }, at(3), base)).toBe(false);
    expect(canAutoMoment({ todayCount: 0, lastAt: 0 }, at(12), base)).toBe(true);
  });
});

describe("规则行与短确认", () => {
  it("告诉模型用 [说说] 且正文写在后面", () => {
    const line = momentRuleLine();
    expect(line).toContain("[说说]");
    expect(line).toContain("20~80");
    expect(line).toContain("不要输出 [说说]");
  });

  it("短确认不是正文", () => {
    expect(MOMENT_POSTED_TEXT).toBe("发好啦，去空间看看");
    expect(MOMENT_FAILED_TEXT).toContain("没发出去");
  });
});
