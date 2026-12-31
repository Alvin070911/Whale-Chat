import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  calendarChatPrompt,
  cleanTranslation,
  detectSourceLanguage,
  languageName,
  languagePromptLine,
  normalizeFestivals,
  normalizeLanguage,
  pickSessionPersona,
  relationshipPromptLine,
  resolveSourceLanguage,
  todayFestivalLine,
  translatePrompt,
} from "../index.js";

// 单测不碰真实插件日志（~/.dsh/whale-chat-plugin.log）
process.env.WHALE_PLUGIN_LOG_FILE = "off";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8"));

describe("v0.4.0：版本号", () => {
  it("package.json 版本升到 0.4.0（hello 版本在 e2e 里验证）", () => {
    expect(pkg.version).toBe("0.4.0");
  });
});

describe("人格基准：本对话人格 → 全局人格 → config.persona → DEFAULT_PERSONA", () => {
  it("本对话人格非空时优先，trim 后使用", () => {
    expect(pickSessionPersona("  本对话人格  ", "全局人格", "配置人格", "默认人格")).toBe("本对话人格");
  });

  it("本对话人格为空 / 空白时用全局人格", () => {
    expect(pickSessionPersona("", "全局人格", "配置人格", "默认人格")).toBe("全局人格");
    expect(pickSessionPersona("   ", "  全局人格  ", "配置人格", "默认人格")).toBe("全局人格");
    expect(pickSessionPersona(undefined, "全局人格", "配置人格", "默认人格")).toBe("全局人格");
  });

  it("全局人格也没有时退回 config.persona，再退回默认人格", () => {
    expect(pickSessionPersona("", "", "配置人格", "默认人格")).toBe("配置人格");
    expect(pickSessionPersona("", "  ", "  配置人格 ", "默认人格")).toBe("配置人格");
    expect(pickSessionPersona("", "", "", "默认人格")).toBe("默认人格");
    expect(pickSessionPersona(null, null, null, "默认人格")).toBe("默认人格");
  });
});

describe("语言：白名单归一化与提示行", () => {
  it("支持 8 种语言代码，中文名与桌面/host 一致", () => {
    expect(normalizeLanguage("zh")).toBe("zh");
    expect(normalizeLanguage("ja")).toBe("ja");
    expect(normalizeLanguage("en")).toBe("en");
    expect(normalizeLanguage("ko")).toBe("ko");
    expect(normalizeLanguage("fr")).toBe("fr");
    expect(normalizeLanguage("de")).toBe("de");
    expect(normalizeLanguage("es")).toBe("es");
    expect(normalizeLanguage("ru")).toBe("ru");
    expect(languageName("ja")).toBe("日语");
    expect(languageName("en")).toBe("英语");
    expect(languageName("ko")).toBe("韩语");
    expect(languageName("fr")).toBe("法语");
    expect(languageName("de")).toBe("德语");
    expect(languageName("es")).toBe("西班牙语");
    expect(languageName("ru")).toBe("俄语");
  });

  it("空值 / 非法值 / 大小写不一致都归一化为中文", () => {
    for (const value of ["", "  ", undefined, null, "ZH", "xx", "jp", "zh-CN", 123]) {
      expect(normalizeLanguage(value), String(value)).toBe("zh");
    }
    expect(languageName("")).toBe("中文");
    expect(languageName(undefined)).toBe("中文");
    expect(languageName("xx")).toBe("xx");
  });

  it("语言提示行：中文/空不注入，其它语言用中文名", () => {
    for (const value of ["zh", "", "  ", undefined, null, "xx"]) {
      expect(languagePromptLine(value), String(value)).toBe("");
    }
    expect(languagePromptLine("ja")).toBe(
      "【语言】对方使用语言是日语。请始终用自然的日语回复主人；翻译由系统单独显示。",
    );
    expect(languagePromptLine("en")).toBe(
      "【语言】对方使用语言是英语。请始终用自然的英语回复主人；翻译由系统单独显示。",
    );
    expect(languagePromptLine("es")).toBe(
      "【语言】对方使用语言是西班牙语。请始终用自然的西班牙语回复主人；翻译由系统单独显示。",
    );
    for (const code of ["ko", "fr", "de", "ru"]) {
      const name = languageName(code);
      expect(languagePromptLine(code)).toBe(
        "【语言】对方使用语言是" + name + "。请始终用自然的" + name + "回复主人；翻译由系统单独显示。",
      );
    }
  });
});

describe("关系：提示行与 12 字上限", () => {
  it("有设置时按契约原样注入", () => {
    expect(relationshipPromptLine("朋友")).toBe(
      "【关系】对话设置里你和对方的关系是「朋友」。按这个关系自然相处；人格里若有更具体写法，以更具体的为准。",
    );
    expect(relationshipPromptLine("  恋人  ")).toBe(
      "【关系】对话设置里你和对方的关系是「恋人」。按这个关系自然相处；人格里若有更具体写法，以更具体的为准。",
    );
  });

  it("空 / 空白不注入；超过 12 个字符截到 12 个", () => {
    for (const value of ["", "   ", undefined, null]) {
      expect(relationshipPromptLine(value)).toBe("");
    }
    const long = "一二三四五六七八九十甲乙丙丁";
    const line = relationshipPromptLine(long);
    expect(line).toContain("「一二三四五六七八九十甲乙」");
    expect(line).not.toContain("丙");
    expect(line).not.toContain("丁");
    // 按字符（码点）截，不把 emoji 拆坏
    const emoji = relationshipPromptLine("😀".repeat(13));
    expect(emoji).toContain("「" + "😀".repeat(12) + "」");
    expect(emoji).not.toContain("😀".repeat(13));
  });
});

describe("节日 / 节气：名称归一化与普通聊天提示行", () => {
  it("接受字符串或 { name }、去空去重保序", () => {
    expect(normalizeFestivals(["冬至", " 圣诞节 ", "", null, "冬至", { name: "元旦" }, { name: "  " }])).toEqual([
      "冬至",
      "圣诞节",
      "元旦",
    ]);
    expect(normalizeFestivals(null)).toEqual([]);
    expect(normalizeFestivals("冬至")).toEqual([]);
    expect(normalizeFestivals([{ name: 123 }])).toEqual(["123"]);
  });

  it("有节日才注入；单个/多个名称拼接", () => {
    expect(todayFestivalLine(["冬至"])).toBe(
      "【今天】今天是冬至。如果合适可以自然提一句或送个祝福，不要生硬，也不要每轮重复。",
    );
    expect(todayFestivalLine(["冬至", "圣诞节"])).toBe(
      "【今天】今天是冬至、圣诞节。如果合适可以自然提一句或送个祝福，不要生硬，也不要每轮重复。",
    );
    for (const value of [[], null, undefined, [""], [null], "冬至"]) {
      expect(todayFestivalLine(value)).toBe("");
    }
  });
});

describe("calendarChatPrompt：节日/节气 + 关系/语言", () => {
  const now = new Date(2026, 11, 26, 9, 30, 0);
  const item = { kind: "event", title: "开会", date: "2026-12-26", startTime: "14:00", endTime: "15:00" };

  it("只有安排（旧行为）：不带节日/关系/语言，带清单", () => {
    const prompt = calendarChatPrompt({ kind: "morning", items: [item], now });
    expect(prompt).toContain("【早报】");
    expect(prompt).toContain("1~3 句");
    expect(prompt).toContain("- [日程] 开会｜2026-12-26 14:00-15:00");
    expect(prompt).toContain("清单：");
    expect(prompt).not.toContain("【节日】");
    expect(prompt).not.toContain("【关系】");
    expect(prompt).not.toContain("【语言】");
  });

  it("早报只有节日/节气：送 1~2 句祝福、不编日程、不列空清单", () => {
    const prompt = calendarChatPrompt({ kind: "morning", items: [], festivals: ["冬至"], now });
    expect(prompt).toContain("【早报】");
    expect(prompt).toContain("【节日】今天是冬至。");
    expect(prompt).toContain("1~2 句节日/节气祝福");
    expect(prompt).toContain("不要编造或提及日程安排");
    expect(prompt).not.toContain("清单：");
    expect(prompt).not.toContain("（空）");
    expect(prompt).not.toContain("4:00");
  });

  it("早报 安排 + 节日：先播报安排再自然带一句祝福，清单保留", () => {
    const prompt = calendarChatPrompt({
      kind: "morning",
      items: [item],
      festivals: ["冬至", "圣诞节"],
      now,
    });
    expect(prompt).toContain("【节日】今天是冬至、圣诞节。");
    expect(prompt).toContain("1~3 句");
    expect(prompt).toContain("别编清单里没有的内容");
    expect(prompt).toContain("节日/节气祝福");
    expect(prompt).toContain("- [日程] 开会｜2026-12-26 14:00-15:00");
    expect(prompt).toContain("清单：");
  });

  it("到点提醒也支持纯节日与安排+节日；没有清单时不做空清单", () => {
    const only = calendarChatPrompt({ kind: "due", items: [], festivals: ["冬至"], now });
    expect(only).toContain("【自动提醒】");
    expect(only).toContain("【节日】今天是冬至。");
    expect(only).toContain("1~2 句节日/节气祝福或关心");
    expect(only).toContain("不要编造日程");
    expect(only).not.toContain("清单：");

    const combo = calendarChatPrompt({ kind: "due", items: [item], festivals: ["冬至"], now });
    expect(combo).toContain("只写 1 句");
    expect(combo).toContain("节日/节气祝福");
    expect(combo).toContain("- [日程] 开会｜2026-12-26 14:00-15:00");
    expect(combo).toContain("清单：");
  });

  it("关系 / 语言（若设置）也注入到点/早报 prompt", () => {
    const prompt = calendarChatPrompt({
      kind: "morning",
      items: [item],
      festivals: ["冬至"],
      relationship: "搭档",
      language: "ja",
      now,
    });
    expect(prompt).toContain(
      "【关系】对话设置里你和对方的关系是「搭档」。按这个关系自然相处；人格里若有更具体写法，以更具体的为准。",
    );
    expect(prompt).toContain("【语言】对方使用语言是日语。请始终用自然的日语回复主人；翻译由系统单独显示。");
    const zh = calendarChatPrompt({ kind: "due", items: [item], relationship: "朋友", language: "zh", now });
    expect(zh).toContain("【关系】");
    expect(zh).not.toContain("【语言】");
  });
});

describe("translatePrompt：只带任务文本 + 目标语言 + 指令", () => {
  it("包含目标语言中文名、原文与不调工具/只输出译文的指令", () => {
    const prompt = translatePrompt({ text: "你好，今天过得怎么样？", targetLang: "ja", sourceLang: "zh" });
    expect(prompt).toContain("【翻译任务】");
    expect(prompt).toContain("翻译成日语");
    expect(prompt).toContain("你好，今天过得怎么样？");
    expect(prompt).toContain("只输出译文本身");
    expect(prompt).toContain("不要调用任何工具");
    expect(prompt).toContain("不要查看或修改聊天记录");
    expect(prompt).toContain("待翻译文本：\n你好，今天过得怎么样？");
  });

  it("目标中文/英语等都能翻译；没有多余的人设/聊天/关系/语言/日记提示", () => {
    expect(translatePrompt({ text: "こんにちは", targetLang: "zh" })).toContain("翻译成中文");
    expect(translatePrompt({ text: "こんにちは", targetLang: "en" })).toContain("翻译成英语");
    const prompt = translatePrompt({ text: "第一行\n第二行", targetLang: "ko" });
    expect(prompt).toContain("翻译成韩语");
    expect(prompt).toContain("第一行\n第二行");
    for (const banned of ["【语言】", "【关系】", "【写日记】", "【早报】", "【自动提醒】", "主人说：", "大肥鱼", "人格"]) {
      expect(prompt).not.toContain(banned);
    }
  });
});

describe("源语言识别：host 的 sourceLang=\"auto\" 回具体语言码", () => {
  it("按文字脚本识别中/日/韩/俄", () => {
    expect(detectSourceLanguage("今天天气很好，一起出去玩吧？", "ja")).toBe("zh");
    expect(detectSourceLanguage("こんにちは、元気ですか？", "zh")).toBe("ja");
    expect(detectSourceLanguage("안녕하세요, 잘 지내요?", "zh")).toBe("ko");
    expect(detectSourceLanguage("Привет, как дела?", "zh")).toBe("ru");
    expect(detectSourceLanguage("你好", "zh")).toBe("zh");
    // 目标不是中文时，按主机规则原文一定是中文（即使夹着英文产品名 / 俄文地名）
    expect(detectSourceLanguage("我用 iPhone 拍了照", "ja")).toBe("zh");
    expect(detectSourceLanguage("我喜欢 Москва", "ja")).toBe("zh");
  });

  it("拉丁字母按特征字符与常用词识别英/法/德/西", () => {
    expect(detectSourceLanguage("Hello, how are you?", "zh")).toBe("en");
    expect(detectSourceLanguage("I am tired", "zh")).toBe("en");
    expect(detectSourceLanguage("Bonjour, je suis très content", "zh")).toBe("fr");
    expect(detectSourceLanguage("Ça va?", "zh")).toBe("fr");
    expect(detectSourceLanguage("Ich bin sehr müde", "zh")).toBe("de");
    expect(detectSourceLanguage("Danke schön", "zh")).toBe("de");
    expect(detectSourceLanguage("Hola, estoy muy cansado", "zh")).toBe("es");
    expect(detectSourceLanguage("¿Cómo estás?", "zh")).toBe("es");
  });

  it("空/纯符号返回空；目标非中文时兜底中文", () => {
    expect(detectSourceLanguage("", "zh")).toBe("");
    expect(detectSourceLanguage("123 😀", "zh")).toBe("");
    expect(detectSourceLanguage("123 😀", "ja")).toBe("zh");
    expect(detectSourceLanguage("OK", "zh")).toBe("en");
  });

  it("resolveSourceLanguage：具体值沿用，auto/空才检测", () => {
    expect(resolveSourceLanguage("今天好累", "auto", "ja")).toBe("zh");
    expect(resolveSourceLanguage("お疲れさま", "auto", "zh")).toBe("ja");
    expect(resolveSourceLanguage("今天好累", "", "ja")).toBe("zh");
    expect(resolveSourceLanguage("お疲れさま", "ja", "zh")).toBe("ja");
    expect(resolveSourceLanguage("お疲れさま", " JA ", "zh")).toBe("ja");
    expect(resolveSourceLanguage("Hello", "en", "zh")).toBe("en");
  });
});

describe("cleanTranslation：只留译文", () => {
  it("原样/多行译文保留", () => {
    expect(cleanTranslation("こんにちは")).toBe("こんにちは");
    expect(cleanTranslation("  第一行\n第二行  ")).toBe("第一行\n第二行");
    expect(cleanTranslation("中文")).toBe("中文");
    expect(cleanTranslation("他说“你好”")).toBe("他说“你好”");
  });

  it("清掉「译文：」「翻译成日语：」「以下是译文：」等前缀", () => {
    expect(cleanTranslation("译文：こんにちは")).toBe("こんにちは");
    expect(cleanTranslation("翻译：こんにちは")).toBe("こんにちは");
    expect(cleanTranslation("翻译结果：こんにちは")).toBe("こんにちは");
    expect(cleanTranslation("翻译成日语：こんにちは")).toBe("こんにちは");
    expect(cleanTranslation("Translation: Hello")).toBe("Hello");
    expect(cleanTranslation("以下是译文：\nこんにちは")).toBe("こんにちは");
    expect(cleanTranslation("好的，这是日语译文：\nこんにちは")).toBe("こんにちは");
    expect(cleanTranslation("好的，以下是翻译成日语的译文：こんにちは")).toBe("こんにちは");
    expect(cleanTranslation("以下是译文：\n第一行\n第二行")).toBe("第一行\n第二行");
  });

  it("清掉引号、粗体、代码围栏 / 行内代码等 Markdown 包装", () => {
    expect(cleanTranslation("「こんにちは」")).toBe("こんにちは");
    expect(cleanTranslation("『こんにちは』")).toBe("こんにちは");
    expect(cleanTranslation("“こんにちは”")).toBe("こんにちは");
    expect(cleanTranslation("\"Hello\"")).toBe("Hello");
    expect(cleanTranslation("**こんにちは**")).toBe("こんにちは");
    expect(cleanTranslation("**译文：** こんにちは")).toBe("こんにちは");
    expect(cleanTranslation("# こんにちは")).toBe("こんにちは");
    expect(cleanTranslation("```\nこんにちは\n```")).toBe("こんにちは");
    expect(cleanTranslation("```text\nこんにちは\n```")).toBe("こんにちは");
    expect(cleanTranslation("`こんにちは`")).toBe("こんにちは");
    expect(cleanTranslation("译文：「こんにちは」")).toBe("こんにちは");
    expect(cleanTranslation("\"译文：こんにちは\"")).toBe("こんにちは");
  });

  it("清完为空返回空串（调用方报失败）", () => {
    for (const value of ["", "   ", null, undefined, "译文：", "```\n\n```", "```\n```", "** **", "「」"]) {
      expect(cleanTranslation(value), JSON.stringify(value)).toBe("");
    }
  });
});
