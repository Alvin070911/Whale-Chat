import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  calendarChatPrompt,
  calendarContextBlock,
  calendarIntent,
  calendarRuleLine,
  cleanCalendarReply,
  parseCalendarDirectives,
} from "../index.js";

// 单测不碰真实插件日志（~/.dsh/whale-chat-plugin.log）：默认关掉，需要验证日志的用例再指到临时文件
process.env.WHALE_PLUGIN_LOG_FILE = "off";

// 2026-12-26 是周六
const now = new Date(2026, 11, 26, 9, 30, 0);

describe("calendarIntent：什么时候该注入日历上下文", () => {
  it("显式日历词直接触发", () => {
    const words = [
      "提醒我吃药",
      "记个日程",
      "有个任务要交",
      "待办清单",
      "帮我安排一下",
      "看看日历",
      "计划一下周末",
      "现在几点",
      "别忘了带伞",
      "明天约会",
      "下午开会",
      "截止时间是周五",
      "行程发我",
      "预约个号",
      "碰头地点",
      "见面时间",
      "帮我记一下",
      "记一下这件事",
    ];
    for (const text of words) expect(calendarIntent(text), text).toBe(true);
  });

  it("Lead 指定的口径：日期词必须带查询/计划意图", () => {
    expect(calendarIntent("今天好累")).toBe(false);
    expect(calendarIntent("明天有什么安排")).toBe(true);
    expect(calendarIntent("提醒我明天9点吃药")).toBe(true);
    expect(calendarIntent("明天我要做什么")).toBe(true);
    expect(calendarIntent("今天下午三点开会")).toBe(true);
  });

  it("只有日期/时间词时看意图：问安排 / 做计划才触发", () => {
    expect(calendarIntent("今天天气不错")).toBe(false);
    expect(calendarIntent("明天下午三点")).toBe(false);
    expect(calendarIntent("昨天好累")).toBe(false);
    expect(calendarIntent("今天有空吗")).toBe(true);
    expect(calendarIntent("明天记得带伞")).toBe(true);
    expect(calendarIntent("今天下午三点做什么")).toBe(true);
    expect(calendarIntent("周末有什么安排")).toBe(true);
    expect(calendarIntent("明天有哪些事")).toBe(true);
    expect(calendarIntent("3点叫我")).toBe(true);
    expect(calendarIntent("今天几号")).toBe(true);
    expect(calendarIntent("周三干嘛")).toBe(true);
    expect(calendarIntent("12月27日有什么事")).toBe(true);
    expect(calendarIntent("现在什么时间")).toBe(true);
  });

  it("普通聊天、告别、写日记不触发（不抢日记流程）", () => {
    for (const text of ["在吗", "晚安", "哈哈", "吃饭了吗", "发句语音", "翻唱", "写日记", "今天写日记", "没时间", "", "   "]) {
      expect(calendarIntent(text), text).toBe(false);
    }
    expect(calendarIntent(null)).toBe(false);
    expect(calendarIntent(undefined)).toBe(false);
  });
});

describe("parseCalendarDirectives：指令格式", () => {
  it("四种基本指令 + 前面的话", () => {
    const raw = [
      "好，记下了",
      "[提醒 2026-12-27 21:00] 吃药",
      "[日程 2026-12-27 14:00-15:00] 开会",
      "[任务 2026-12-27 18:00] 交报告",
      "[任务] 买牛奶",
    ].join("\n");
    const parsed = parseCalendarDirectives(raw, now);
    expect(parsed.before).toBe("好，记下了");
    expect(parsed.cleaned).toBe("好，记下了");
    expect(parsed.directives).toEqual([
      { kind: "reminder", title: "吃药", date: "2026-12-27", startTime: "21:00", endTime: null, remindBefore: 0, repeat: "none" },
      { kind: "event", title: "开会", date: "2026-12-27", startTime: "14:00", endTime: "15:00", remindBefore: 10, repeat: "none" },
      { kind: "task", title: "交报告", date: "2026-12-27", startTime: "18:00", endTime: null, remindBefore: 10, repeat: "none" },
      { kind: "task", title: "买牛奶", date: null, startTime: null, endTime: null, remindBefore: -1, repeat: "none" },
    ]);
  });

  it("相对日期：今天/明天/后天/大后天", () => {
    const raw = [
      "[提醒 今天 07:30] 吃早饭",
      "[任务 明天] 写周报",
      "[日程 后天 10:00] 体检",
      "[提醒 大后天 20:00] 还书",
    ].join("\n");
    const { directives } = parseCalendarDirectives(raw, now);
    expect(directives.map((item) => [item.title, item.date, item.startTime])).toEqual([
      ["吃早饭", "2026-12-26", "07:30"],
      ["写周报", "2026-12-27", null],
      ["体检", "2026-12-28", "10:00"],
      ["还书", "2026-12-29", "20:00"],
    ]);
  });

  it("跨年：12-31 说 明天/大后天 落到下一年", () => {
    const lastDay = new Date(2026, 11, 31, 20, 0, 0);
    const { directives } = parseCalendarDirectives("[提醒 明天 08:00] 元旦\n[提醒 大后天 08:00] 上班", lastDay);
    expect(directives.map((item) => item.date)).toEqual(["2027-01-01", "2027-01-03"]);
  });

  it("缺省值：日程提前 10、没写时间按 09:00；任务有日期提前 10；提醒提前 0", () => {
    const raw = [
      "[日程 2026-12-27] 开会",
      "[任务 2026-12-27] 交报告",
      "[提醒 2026-12-27 21:00 提前=10] 吃药",
    ].join("\n");
    const { directives } = parseCalendarDirectives(raw, now);
    expect(directives[0]).toMatchObject({ kind: "event", startTime: "09:00", endTime: null, remindBefore: 10, repeat: "none" });
    expect(directives[1]).toMatchObject({ kind: "task", startTime: null, remindBefore: 10, repeat: "none" });
    expect(directives[2]).toMatchObject({ kind: "reminder", remindBefore: 0 });
  });

  it("可选属性：重复 / 提前（中文键，空格分隔）", () => {
    const raw = [
      "[任务 2026-12-27 18:00 重复=每周 提前=30] 交周报",
      "[日程 2026-12-27 14:00-15:00 提前=不提醒 重复=每月] 例会",
      "[提醒 2026-12-27 21:00 重复=每日 提前=不提醒] 吃药",
      "[任务 2026-12-27 18:00 重复=每天 提前=0] 打卡",
      "[任务 2026-12-27 18:00 重复=不重复 提前=5] 寄快递",
    ].join("\n");
    const { directives } = parseCalendarDirectives(raw, now);
    expect(directives.map((item) => [item.repeat, item.remindBefore])).toEqual([
      ["weekly", 30],
      ["monthly", -1],
      ["daily", 0],
      ["daily", 0],
      ["none", 5],
    ]);
  });

  it("无日期任务：时间/重复/提前都不适用，统一归一化", () => {
    const parsed = parseCalendarDirectives("[任务 提前=10 重复=每天] 买牛奶\n[任务 18:00] 顺路取快递", now);
    expect(parsed.directives).toEqual([
      { kind: "task", title: "买牛奶", date: null, startTime: null, endTime: null, remindBefore: -1, repeat: "none" },
      { kind: "task", title: "顺路取快递", date: null, startTime: null, endTime: null, remindBefore: -1, repeat: "none" },
    ]);
  });

  it("时间归一化 H:mm → HH:mm；全角括号 / 全角等号 / 冒号分隔也认", () => {
    const raw = [
      "[提醒 2026-12-27 9:05] 喝水",
      "［任务 2026-12-27 18:00 重复＝每天 提前＝5］ 交报告",
      "[日程：2026-12-27 9:00-10:30] 晨会",
    ].join("\n");
    const { directives } = parseCalendarDirectives(raw, now);
    expect(directives.map((item) => [item.kind, item.startTime, item.endTime, item.repeat, item.remindBefore])).toEqual([
      ["reminder", "09:05", null, "none", 0],
      ["task", "18:00", null, "daily", 5],
      ["event", "09:00", "10:30", "none", 10],
    ]);
  });

  it("同一行写多条指令：按候选拆开，第二条不会变成标题", () => {
    const parsed = parseCalendarDirectives(
      "好，记下了\n[提醒 2026-12-27 21:00] 吃药 [日程 2026-12-27 14:00-15:00] 开会\n[任务] 买牛奶 [任务] 买面包",
      now,
    );
    expect(parsed.directives.map((item) => [item.kind, item.title])).toEqual([
      ["reminder", "吃药"],
      ["event", "开会"],
      ["task", "买牛奶"],
      ["task", "买面包"],
    ]);
    expect(parsed.cleaned).toBe("好，记下了");
  });

  it("指令前面有短话：短话留下，指令去掉", () => {
    const parsed = parseCalendarDirectives("好的 [任务] 买牛奶", now);
    expect(parsed.before).toBe("好的");
    expect(parsed.cleaned).toBe("好的");
    expect(parsed.directives).toEqual([
      { kind: "task", title: "买牛奶", date: null, startTime: null, endTime: null, remindBefore: -1, repeat: "none" },
    ]);
  });

  it("标题去首尾空白、去掉顺手带上的聊天标记、最长 200", () => {
    expect(parseCalendarDirectives("[任务]   买牛奶  ", now).directives[0].title).toBe("买牛奶");
    expect(parseCalendarDirectives("[提醒 2026-12-27 21:00] 吃药 [表情:抱抱]", now).directives[0].title).toBe("吃药");
    const longTitle = "长".repeat(210);
    expect(parseCalendarDirectives("[任务] " + longTitle, now).directives[0].title).toBe("长".repeat(200));
  });

  it("非法项忽略、不抛异常、也不把原文留在 cleaned 里", () => {
    const badLines = [
      "[提醒 2026-02-30 09:00] 坏日期",
      "[提醒 2026-13-01 09:00] 坏月份",
      "[提醒 2026-12-27 25:00] 坏时间",
      "[提醒 2026-12-27] 提醒没写时间",
      "[提醒 21:00] 提醒没写日期",
      "[日程 14:00] 日程没写日期",
      "[日程 2026-12-27 15:00-14:00] 结束早于开始",
      "[任务 2026-12-27 14:00-15:00] 任务不能带结束时间",
      "[提醒 2026-12-27 14:00-15:00] 提醒不能带结束时间",
      "[任务 2026-12-27 18:00 提前=7] 非法提前",
      "[任务 2026-12-27 18:00 重复=每年] 非法重复",
      "[任务 2026-12-27 18:00 备注=吃药] 认不出的属性",
      "[任务 2026-12-27 18:00 提前=5 提前=10] 重复属性",
      "[任务]   ",
      "[提醒 2026-12-27 21:00 吃药",
      "[任务 2026-12-27 18:00]",
    ];
    for (const line of badLines) {
      const parsed = parseCalendarDirectives(line, now);
      expect(parsed.directives, line).toEqual([]);
      expect(parsed.cleaned, line).toBe("");
      expect(parsed.before, line).toBe("");
    }
  });

  it("合法与非法混在一段里：合法的照常认，非法的清掉", () => {
    const raw = [
      "好，记下了",
      "[提醒 2026-12-27 21:00] 吃药",
      "[提醒 2026-02-30 09:00] 坏日期",
      "早点睡",
    ].join("\n");
    const parsed = parseCalendarDirectives(raw, now);
    expect(parsed.directives).toHaveLength(1);
    expect(parsed.directives[0].title).toBe("吃药");
    expect(parsed.cleaned).toBe("好，记下了\n早点睡");
    expect(parsed.before).toBe("好，记下了");
  });

  it("不误伤普通方括号文本：[说]/[图]/[表情]/[日记]/[Skip]/[日历]", () => {
    const raw = "[说:你好] [图:一只猫] [表情:开心] [日记 2026-12-26] 今天下雪了 [Skip] [日历]";
    const parsed = parseCalendarDirectives(raw, now);
    expect(parsed.directives).toEqual([]);
    expect(parsed.cleaned).toBe(raw);
    expect(parsed.before).toBe(raw);
  });

  it("没有日历指令时原样返回（before = cleaned = 原文 trim）", () => {
    const raw = "  [说:晚安] 今天好累\n\n明天见  ";
    const parsed = parseCalendarDirectives(raw, now);
    expect(parsed.directives).toEqual([]);
    expect(parsed.before).toBe(raw.trim());
    expect(parsed.cleaned).toBe(raw.trim());
  });

  it("指令后面的补充话留在 cleaned 里", () => {
    const parsed = parseCalendarDirectives("好\n[提醒 2026-12-27 21:00] 吃药\n记得按时吃", now);
    expect(parsed.before).toBe("好");
    expect(parsed.cleaned).toBe("好\n记得按时吃");
  });

  it("非法指令会记日志（写到 WHALE_PLUGIN_LOG_FILE 指定的临时文件）", () => {
    const dir = mkdtempSync(join(tmpdir(), "whale-cal-log-"));
    const file = join(dir, "plugin.log");
    const previous = process.env.WHALE_PLUGIN_LOG_FILE;
    process.env.WHALE_PLUGIN_LOG_FILE = file;
    try {
      parseCalendarDirectives("[提醒 2026-02-30 09:00] 坏日期", now);
      const log = readFileSync(file, "utf8");
      expect(log).toContain("日历指令格式不合法");
      expect(log).toContain("2026-02-30");
    } finally {
      process.env.WHALE_PLUGIN_LOG_FILE = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("calendarRuleLine：规则行", () => {
  it("带今天/明天日期、四种指令示例、可选属性、不调工具、不用日记代替", () => {
    const line = calendarRuleLine(now);
    expect(line).toContain("【日历】");
    expect(line).toContain("2026-12-26");
    expect(line).toContain("2026-12-27");
    expect(line).toContain("[提醒 2026-12-27 21:00] 吃药");
    expect(line).toContain("[日程 2026-12-27 14:00-15:00] 开会");
    expect(line).toContain("[任务 2026-12-27 18:00] 交报告");
    expect(line).toContain("[任务] 买牛奶");
    expect(line).toContain("重复=每天|每周|每月|不重复");
    expect(line).toContain("提前=0|5|10|15|30|不提醒");
    expect(line).toMatch(/先回一句短话/);
    expect(line).toMatch(/不确定/);
    expect(line).toMatch(/不要调用任何工具/);
    expect(line).toMatch(/不要用 \[日记\] 代替/);
  });
});

describe("calendarContextBlock：接下来 7 天清单", () => {
  const items = [
    { kind: "event", title: "开会", date: "2026-12-27", startTime: "14:00", endTime: "15:00", done: false, createdAt: 1 },
    { kind: "reminder", title: "吃药", date: "2026-12-27", startTime: "21:00", done: false, createdAt: 2 },
    { kind: "task", title: "交报告", date: "2026-12-28", startTime: null, done: false, createdAt: 3 },
    { kind: "task", title: "买牛奶", date: null, startTime: null, done: false, createdAt: 4 },
    { kind: "task", title: "已完成", date: "2026-12-27", startTime: "08:00", done: true, createdAt: 5 },
    { kind: "event", title: "太远", date: "2027-01-02", startTime: "10:00", done: false, createdAt: 6 },
    { kind: "event", title: "过去", date: "2026-12-25", startTime: "10:00", done: false, createdAt: 7 },
    { kind: "event", title: "今天", date: "2026-12-26", startTime: "09:00", done: false, createdAt: 8 },
  ];

  it("按日期/时间排序，格式紧凑；今天到最后一天（+6）都算，done/范围外不列", () => {
    const block = calendarContextBlock(items, now);
    expect(block).toContain("【日历·接下来】");
    expect(block).toContain("2026-12-26");
    expect(block).toContain("2027-01-01");
    expect(block).toContain("12-26 周六 09:00 今天（日程）");
    expect(block).toContain("12-27 周日 14:00-15:00 开会（日程）");
    expect(block).toContain("12-27 周日 21:00 吃药（提醒）");
    expect(block).toContain("12-28 周一 交报告（任务）");
    expect(block).toContain("无日期 买牛奶（任务）");
    expect(block).not.toContain("已完成");
    expect(block).not.toContain("太远");
    expect(block).not.toContain("过去");
    expect(block.indexOf("12-26 周六")).toBeLessThan(block.indexOf("12-27 周日 14:00-15:00"));
    expect(block.indexOf("12-27 周日 14:00-15:00")).toBeLessThan(block.indexOf("12-27 周日 21:00"));
    expect(block.indexOf("12-27 周日 21:00")).toBeLessThan(block.indexOf("12-28 周一"));
    expect(block.indexOf("12-28 周一")).toBeLessThan(block.indexOf("无日期 买牛奶"));
  });

  it("空清单也明确告诉模型没有，免得瞎编", () => {
    for (const empty of [[], null, undefined, "x", [null, {}, { kind: "event", title: "" }]]) {
      const block = calendarContextBlock(empty, now);
      expect(block).toContain("【日历·接下来】");
      expect(block).toContain("没有安排");
    }
  });

  it("最多 30 条，超出的标注还有几条", () => {
    const many = Array.from({ length: 35 }, (_, index) => ({
      kind: "task",
      title: "任务" + index,
      date: "2026-12-27",
      startTime: "09:00",
      done: false,
      createdAt: index,
    }));
    const block = calendarContextBlock(many, now);
    expect(block.split("\n").filter((line) => line.includes("（任务）"))).toHaveLength(30);
    expect(block).toContain("还有 5 条没列出");
    expect(block).toContain("任务0");
    expect(block).toContain("任务29");
    expect(block).not.toContain("任务30");
  });

  it("长标题截断，不把整段备注塞进去", () => {
    const block = calendarContextBlock(
      [{ kind: "event", title: "很".repeat(60), date: "2026-12-27", startTime: "10:00", note: "备注不该出现" }],
      now,
    );
    expect(block).toContain("很".repeat(40) + "…");
    expect(block).not.toContain("备注不该出现");
  });
});

describe("cleanCalendarReply：清理到点提醒/早报的模型输出", () => {
  it("去掉称呼前缀、表情/语音标记、Markdown、引号", () => {
    expect(cleanCalendarReply("大肥鱼：该吃药啦 [表情:抱抱]")).toBe("该吃药啦");
    expect(cleanCalendarReply("提醒：该吃药啦")).toBe("该吃药啦");
    expect(cleanCalendarReply("**该吃药啦**")).toBe("该吃药啦");
    expect(cleanCalendarReply("“该吃药啦”")).toBe("该吃药啦");
    expect(cleanCalendarReply("该吃药啦 [说:记得喝水]")).toBe("该吃药啦");
    expect(cleanCalendarReply("该吃药啦 [日历]")).toBe("该吃药啦");
    expect(cleanCalendarReply("【自动提醒】该吃药啦")).toBe("该吃药啦");
    expect(cleanCalendarReply("[早报] 早上好")).toBe("早上好");
    expect(cleanCalendarReply("该吃药啦（系统自动触发）")).toBe("该吃药啦");
    expect(cleanCalendarReply("该吃药啦（自动提醒）")).toBe("该吃药啦");
  });

  it("只剩标记 / 指令时清成空串（调用方回退 fixedText）", () => {
    expect(cleanCalendarReply("[Skip]")).toBe("");
    expect(cleanCalendarReply("[日历]")).toBe("");
    expect(cleanCalendarReply("[提醒 2026-12-27 21:00] 吃药")).toBe("");
    expect(cleanCalendarReply("")).toBe("");
    expect(cleanCalendarReply(null)).toBe("");
  });

  it("指令行去掉、其它话留下", () => {
    expect(cleanCalendarReply("该吃药啦\n[提醒 2026-12-27 21:00] 吃药")).toBe("该吃药啦");
    expect(cleanCalendarReply("好的 [任务] 买牛奶")).toBe("好的");
  });

  it("压掉多余空行、限长 500", () => {
    expect(cleanCalendarReply("该吃药啦\n\n\n别忘了喝水")).toBe("该吃药啦\n\n别忘了喝水");
    expect(cleanCalendarReply("啊".repeat(600))).toHaveLength(500);
  });
});

describe("calendarChatPrompt：到点提醒 / 早报 prompt", () => {
  const dueItems = [
    { kind: "reminder", title: "吃药", date: "2026-12-27", startTime: "21:00", note: "饭后吃" },
  ];

  it("到点提醒：明确系统触发、1 句、不调工具、不带标记、列清单", () => {
    const prompt = calendarChatPrompt({ kind: "due", items: dueItems, now });
    expect(prompt).toContain("【自动提醒】");
    expect(prompt).toContain("不是在和主人聊天");
    expect(prompt).toContain("只写 1 句");
    expect(prompt).toContain("大肥鱼");
    expect(prompt).toContain("- [提醒] 吃药｜2026-12-27 21:00｜备注：饭后吃");
    expect(prompt).toContain("不要调用任何工具");
    expect(prompt).toContain("[日历]/[日记]/[表情]/[说]/[Skip]");
    expect(prompt).toContain("不要解释这是系统触发");
  });

  it("早报：1~3 句、今天日期、多条安排", () => {
    const items = [
      { kind: "event", title: "开会", date: "2026-12-26", startTime: "14:00", endTime: "15:00" },
      { kind: "task", title: "买牛奶", date: "2026-12-26" },
    ];
    const prompt = calendarChatPrompt({ kind: "morning", items, now });
    expect(prompt).toContain("【早报】");
    expect(prompt).toContain("不是在和主人聊天");
    expect(prompt).toContain("2026-12-26 周六");
    expect(prompt).toContain("1~3 句");
    expect(prompt).toContain("- [日程] 开会｜2026-12-26 14:00-15:00");
    expect(prompt).toContain("- [任务] 买牛奶｜2026-12-26");
    expect(prompt).toContain("不要调用任何工具");
  });
});
