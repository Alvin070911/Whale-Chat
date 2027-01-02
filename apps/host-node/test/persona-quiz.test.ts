import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  PERSONA_CARD_SECTIONS,
  PERSONA_HARD_FORMAT,
  PERSONA_LANGUAGES,
  PERSONA_LANGUAGE_CODES,
  PERSONA_RELATIONSHIP_PRESETS,
  PersonaQuizError,
  generatePersonaFromQuiz,
  isPersonaLanguage,
  normalizePersonaLanguage,
  personaFilename,
  personaLanguageName,
  personaQuizMeta,
  readPersonaReference,
  resolvePersonaReferencePath,
  type PersonaQuizAnswer,
  type PersonaQuizMode,
  type PersonaQuizQuestion,
} from "../src/persona-quiz.js";

const meta = personaQuizMeta();
const EXPECTED_IDS = [
  "relationship", "identity", "personality", "tone", "address", "comfort",
  "length", "catchphrase", "praise", "tease", "boundaries", "moments",
];
const BOTH_IDS = EXPECTED_IDS.slice(0, 6);
const SECTION_HEADINGS = ["硬格式（最高优先级）", "身份", "关系", "性格", "说话方式", "情绪", "雷区", "示例"];
const PREFERRED: Record<string, string[]> = {
  relationship: ["朋友"],
  identity: ["writer"],
  personality: ["warm", "sharp"],
  tone: ["gentle"],
  address: ["you"],
  comfort: ["hug"],
  length: ["short_two"],
  catchphrase: ["think"],
  praise: ["shy"],
  tease: ["banter"],
  boundaries: ["no_lie", "no_cold"],
  moments: ["daily", "late_night"],
};
const MOMENT_USER_LINES: Record<string, string> = {
  daily: "今天午饭吃了什么",
  late_night: "睡了没",
  bicker: "你是不是又在摸鱼",
  quiet: "我先忙一会儿",
  cheer: "明天要汇报 有点慌",
  outing: "周末有空吗",
};
const COMFORT_USER_LINE = "今天好累啊";

function questionById(id: string): PersonaQuizQuestion {
  const question = meta.questions.find((item) => item.id === id);
  if (!question) throw new Error("未知题目：" + id);
  return question;
}

function cloneAnswer(answer: PersonaQuizAnswer): PersonaQuizAnswer {
  const copy: PersonaQuizAnswer = { selected: [...(answer.selected ?? [])] };
  if (answer.custom !== undefined) copy.custom = answer.custom;
  return copy;
}

function validAnswers(mode: PersonaQuizMode, overrides: Record<string, PersonaQuizAnswer> = {}): Record<string, PersonaQuizAnswer> {
  const ids = mode === "simple" ? BOTH_IDS : EXPECTED_IDS;
  const answers: Record<string, PersonaQuizAnswer> = {};
  for (const id of ids) {
    const override = overrides[id];
    answers[id] = override ? cloneAnswer(override) : { selected: [...PREFERRED[id]!] };
  }
  for (const [id, answer] of Object.entries(overrides)) {
    if (!(id in answers)) answers[id] = cloneAnswer(answer);
  }
  return answers;
}

function makeInput(mode: PersonaQuizMode, overrides: Record<string, PersonaQuizAnswer> = {}, name = "小满"): { mode: PersonaQuizMode; name: string; answers: Record<string, PersonaQuizAnswer> } {
  return { mode, name, answers: validAnswers(mode, overrides) };
}

function inputWithAnswer(mode: PersonaQuizMode, id: string, answer: unknown): Record<string, unknown> {
  const answers: Record<string, unknown> = { ...validAnswers(mode) };
  answers[id] = answer;
  return { mode, name: "小满", answers };
}

function inputWithoutAnswer(mode: PersonaQuizMode, id: string): Record<string, unknown> {
  const answers = validAnswers(mode);
  delete answers[id];
  return { mode, name: "小满", answers };
}

function expectQuizError(input: unknown, pattern: RegExp): PersonaQuizError {
  try {
    generatePersonaFromQuiz(input);
  } catch (error) {
    expect(error).toBeInstanceOf(PersonaQuizError);
    expect(error).toBeInstanceOf(Error);
    const quizError = error as PersonaQuizError;
    expect(quizError.name).toBe("PersonaQuizError");
    expect(quizError.status).toBe(400);
    expect(quizError.message).toMatch(pattern);
    return quizError;
  }
  throw new Error("预期 generatePersonaFromQuiz 抛出 PersonaQuizError");
}

function hasCjk(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text);
}

function headings(markdown: string): string[] {
  return markdown
    .split("\n")
    .filter((line) => line.startsWith("## "))
    .map((line) => line.slice(3));
}

function sectionBody(markdown: string, heading: string): string {
  const marker = "## " + heading + "\n";
  const start = markdown.indexOf(marker);
  if (start < 0) throw new Error("缺少小节：" + heading);
  const rest = markdown.slice(start + marker.length);
  const next = rest.indexOf("\n## ");
  return (next >= 0 ? rest.slice(0, next) : rest).trim();
}

interface Dialogue {
  user: string;
  replies: string[];
}

function parseDialogues(markdown: string): Dialogue[] {
  const marker = "## 示例\n";
  const start = markdown.indexOf(marker);
  if (start < 0) throw new Error("缺少示例小节");
  const block = markdown.slice(start + marker.length);
  const dialogues: Dialogue[] = [];
  let current: Dialogue | null = null;
  for (const rawLine of block.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("## ")) continue;
    if (line.startsWith("对方：")) {
      if (current) dialogues.push(current);
      current = { user: line.slice(3), replies: [] };
      continue;
    }
    if (line.startsWith("你：")) {
      if (!current) throw new Error("示例里「你」出现在「对方」之前");
      current.replies.push(line.slice(2));
      continue;
    }
    throw new Error("示例里有无法识别的行：" + line);
  }
  if (current) dialogues.push(current);
  return dialogues;
}

const BANNED_IN_EXAMPLES = ["**", "`", "#", ">", "*", "（", "(", "作为 AI", "作为助手", "我理解你的感受", "有什么可以帮你", "希望对你有帮助"];

function assertExamplesFollowHardFormat(markdown: string, minDialogues = 2): void {
  const dialogues = parseDialogues(markdown);
  expect(dialogues.length).toBeGreaterThanOrEqual(minDialogues);
  for (const dialogue of dialogues) {
    expect(dialogue.user.length).toBeGreaterThan(0);
    expect(Array.from(dialogue.user).length).toBeLessThanOrEqual(60);
    expect(dialogue.replies.length).toBeGreaterThanOrEqual(1);
    expect(dialogue.replies.length).toBeLessThanOrEqual(2);
    for (const reply of dialogue.replies) {
      const length = Array.from(reply).length;
      expect(length).toBeGreaterThan(0);
      expect(length).toBeLessThanOrEqual(60);
      expect(reply.endsWith("。")).toBe(false);
      expect(reply.startsWith(" ")).toBe(false);
      expect(reply.endsWith(" ")).toBe(false);
      expect(reply.includes("  ")).toBe(false);
      expect((reply.match(/？/g) ?? []).length).toBeLessThanOrEqual(1);
      expect((reply.match(/！/g) ?? []).length).toBeLessThanOrEqual(1);
      expect(/^([-*+>]|\d+\.)\s/.test(reply)).toBe(false);
      for (const banned of BANNED_IN_EXAMPLES) expect(reply).not.toContain(banned);
    }
  }
}

function assertCardInvariants(markdown: string, name: string): void {
  expect(markdown.endsWith("\n")).toBe(true);
  expect(markdown.endsWith("\n\n")).toBe(false);
  expect(markdown.includes("\r")).toBe(false);
  expect(markdown.includes("\n\n\n")).toBe(false);
  expect(markdown.split("\n")[0]).toBe(`# 人格卡 · ${name}`);
  expect(headings(markdown)).toEqual(SECTION_HEADINGS);
  const hardBlock = sectionBody(markdown, "硬格式（最高优先级）");
  expect(hardBlock.split("\n").filter((line) => line.length > 0)).toEqual(PERSONA_HARD_FORMAT.map((item) => `- ${item}`));
  for (const keyword of ["Markdown", "动作", "短句", "最多 2 条", "60 个字", "句尾不加「。」"]) {
    expect(hardBlock).toContain(keyword);
  }
  for (const heading of SECTION_HEADINGS) {
    expect(sectionBody(markdown, heading).length).toBeGreaterThan(0);
  }
  for (const bad of ["undefined", "NaN", "[object Object]", "${", "{name}", "{relationship}"]) {
    expect(markdown).not.toContain(bad);
  }
  expect(parseDialogues(markdown).length).toBe(2);
  assertExamplesFollowHardFormat(markdown);
}

// ---------------------------------------------------------------------------
// 题库元数据
// ---------------------------------------------------------------------------

describe("题库元数据 personaQuizMeta", () => {
  it("返回契约结构：版本、模式计数 6/12、关系预设", () => {
    expect(meta.version).toBe(1);
    expect(meta.title.length).toBeGreaterThan(0);
    expect(meta.intro.length).toBeGreaterThan(0);
    expect(meta.modes.map((item) => ({ id: item.id, label: item.label, count: item.count }))).toEqual([
      { id: "simple", label: "简易", count: 6 },
      { id: "detailed", label: "具体", count: 12 },
    ]);
    for (const mode of meta.modes) expect(mode.description.length).toBeGreaterThan(0);
    expect(meta.relationshipPresets).toEqual(["朋友", "同学", "恋人", "家人", "同事", "搭档", "主人"]);
    expect(meta.questions).toHaveLength(12);
    expect(meta.questions.filter((item) => item.mode === "both")).toHaveLength(6);
    expect(meta.questions.filter((item) => item.mode === "detailed")).toHaveLength(6);
    expect(meta.questions.slice(0, 6).every((item) => item.mode === "both")).toBe(true);
    expect(meta.questions.slice(6).every((item) => item.mode === "detailed")).toBe(true);
  });

  it("题 id 顺序、选项、多选上限与自定义标记符合约定", () => {
    expect(meta.questions.map((item) => item.id)).toEqual(EXPECTED_IDS);
    const relationship = questionById("relationship");
    expect(relationship.options.map((item) => item.id)).toEqual(meta.relationshipPresets);
    expect(relationship.options.map((item) => item.label)).toEqual(meta.relationshipPresets);
    expect(relationship.allowCustom).toBe(true);
    expect(relationship.multi).toBeUndefined();
    const multiExpect: Record<string, number> = { personality: 2, catchphrase: 3, boundaries: 3, moments: 2 };
    for (const question of meta.questions) {
      expect(question.options.length).toBeGreaterThanOrEqual(4);
      expect(new Set(question.options.map((item) => item.id)).size).toBe(question.options.length);
      expect(new Set(question.options.map((item) => item.label)).size).toBe(question.options.length);
      expect(typeof question.hint).toBe("string");
      expect(question.hint!.length).toBeGreaterThan(0);
      if (multiExpect[question.id] !== undefined) {
        expect(question.multi).toBe(true);
        expect(question.maxSelect).toBe(multiExpect[question.id]);
      } else {
        expect(question.multi).toBeUndefined();
        expect(question.maxSelect).toBeUndefined();
      }
      if (question.allowCustom) {
        expect(typeof question.customPlaceholder).toBe("string");
        expect(question.customPlaceholder!.length).toBeGreaterThan(0);
      } else {
        expect(question.customPlaceholder).toBeUndefined();
      }
    }
    expect(meta.questions.filter((item) => item.allowCustom).map((item) => item.id)).toEqual([
      "relationship", "identity", "personality", "tone", "address", "comfort",
      "catchphrase", "praise", "tease", "boundaries",
    ]);
    expect(questionById("length").allowCustom).toBeUndefined();
    expect(questionById("moments").allowCustom).toBeUndefined();
    // 名字不进题里，也不沿用旧的固定设定
    const metaText = JSON.stringify(meta);
    expect(metaText).not.toContain("大肥鱼");
    expect(metaText).not.toContain("鲸鱼");
    expect(meta.questions.some((item) => item.id === "name")).toBe(false);
    expect(meta.questions.every((item) => !/名字/.test(item.title + JSON.stringify(item.options)))).toBe(true);
  });

  it("每次返回新副本，调用方修改不会污染下一次", () => {
    const first = personaQuizMeta();
    first.title = "被改了";
    first.questions[0]!.title = "被改了";
    first.questions[0]!.options[0]!.label = "被改了";
    first.relationshipPresets.push("陌生人");
    first.modes[0]!.count = 999;
    const second = personaQuizMeta();
    expect(second.title).toBe(meta.title);
    expect(second.questions[0]!.title).toBe(meta.questions[0]!.title);
    expect(second.questions[0]!.options[0]!.label).toBe(meta.questions[0]!.options[0]!.label);
    expect(second.relationshipPresets).toEqual(meta.relationshipPresets);
    expect(second.modes[0]!.count).toBe(6);
    expect(second).toEqual(meta);
  });

  it("题目、选项、提示都是中文内容", () => {
    expect(hasCjk(meta.title)).toBe(true);
    expect(hasCjk(meta.intro)).toBe(true);
    for (const mode of meta.modes) expect(hasCjk(mode.description)).toBe(true);
    for (const question of meta.questions) {
      expect(hasCjk(question.title)).toBe(true);
      expect(hasCjk(question.hint ?? "")).toBe(true);
      for (const option of question.options) expect(hasCjk(option.label)).toBe(true);
      if (question.customPlaceholder) expect(hasCjk(question.customPlaceholder)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 常量与语言辅助
// ---------------------------------------------------------------------------

describe("常量与语言辅助", () => {
  it("PERSONA_LANGUAGES 与桌面语言选项同构同序", () => {
    expect(PERSONA_LANGUAGES.map((item) => item.code)).toEqual(["zh", "ja", "en", "ko", "fr", "de", "es", "ru"]);
    expect(PERSONA_LANGUAGE_CODES).toEqual(["zh", "ja", "en", "ko", "fr", "de", "es", "ru"]);
    expect(PERSONA_LANGUAGES[0]).toEqual({ code: "zh", label: "中文", name: "中文" });
    expect(personaLanguageName("ja")).toBe("日语");
    expect(personaLanguageName("en")).toBe("英语");
    expect(personaLanguageName("ko")).toBe("韩语");
    expect(personaLanguageName("fr")).toBe("法语");
    expect(personaLanguageName("de")).toBe("德语");
    expect(personaLanguageName("es")).toBe("西班牙语");
    expect(personaLanguageName("ru")).toBe("俄语");
    for (const item of PERSONA_LANGUAGES) {
      expect(item.label.length).toBeGreaterThan(0);
      expect(item.name.length).toBeGreaterThan(0);
      expect(isPersonaLanguage(item.code)).toBe(true);
      expect(normalizePersonaLanguage(item.code)).toBe(item.code);
      expect(personaLanguageName(item.code)).toBe(item.name);
    }
    expect(isPersonaLanguage(" ja ")).toBe(true);
    expect(isPersonaLanguage("jp")).toBe(false);
    expect(isPersonaLanguage("")).toBe(false);
    expect(isPersonaLanguage(null)).toBe(false);
    expect(isPersonaLanguage(undefined)).toBe(false);
    expect(normalizePersonaLanguage("jp")).toBe("zh");
    expect(normalizePersonaLanguage("")).toBe("zh");
    expect(normalizePersonaLanguage(undefined)).toBe("zh");
    expect(normalizePersonaLanguage(" en ")).toBe("en");
    expect(normalizePersonaLanguage(" EN ")).toBe("zh");
    expect(personaLanguageName("jp")).toBe("中文");
    expect(personaLanguageName(null)).toBe("中文");
    expect(PERSONA_RELATIONSHIP_PRESETS).toEqual(["朋友", "同学", "恋人", "家人", "同事", "搭档", "主人"]);
  });

  it("硬格式常量覆盖 Markdown / 动作描写 / 短句 / 少条数", () => {
    expect(PERSONA_HARD_FORMAT.length).toBeGreaterThanOrEqual(5);
    const text = PERSONA_HARD_FORMAT.join("\n");
    for (const keyword of ["Markdown", "动作", "短句", "最多 2 条", "60 个字", "句尾不加「。」"]) {
      expect(text).toContain(keyword);
    }
    // #8：不再禁止 Markdown，改为「日常闲聊不用、值得排版时才用」。
    expect(PERSONA_HARD_FORMAT[0]).toContain("步骤");
    expect(PERSONA_HARD_FORMAT[0]).toContain("才用 Markdown");
    expect(PERSONA_HARD_FORMAT[0]).not.toContain("不显示 Markdown");
    expect(PERSONA_CARD_SECTIONS).toEqual(["硬格式", "身份", "关系", "性格", "说话方式", "情绪", "雷区", "示例"]);
  });
});

// ---------------------------------------------------------------------------
// 简易模式
// ---------------------------------------------------------------------------

describe("generatePersonaFromQuiz 简易模式", () => {
  it("6 题生成完整人格卡（含名字、关系与全部硬格式）", () => {
    const result = generatePersonaFromQuiz(makeInput("simple", {}, "小满"));
    expect(result.ok).toBe(true);
    expect(result.name).toBe("小满");
    expect(result.relationship).toBe("朋友");
    expect(result.filename).toBe("小满-人格卡.md");
    assertCardInvariants(result.markdown, "小满");
    expect(result.markdown).toContain("你和对方的关系是「朋友」。平等、松弛的熟人");
    expect(result.markdown).toContain("你叫小满，是一个靠写字过日子的人");
    expect(result.markdown).toContain("温柔耐心：会先接住对方的情绪");
    expect(result.markdown).toContain("嘴毒心软：嘴上不饶人");
    // 简易模式没问到的具体题使用默认值补全，七段仍然完整
    expect(result.markdown).toContain("大多回 1~2 条，每条不超过 25 个字");
    expect(result.markdown).toContain("基本不用固定口头禅");
    expect(result.markdown).toContain("轻轻道谢：「谢谢，你也是」");
    expect(result.markdown).toContain("不接招，笑一笑就过去");
    expect(result.markdown).toContain("最受不了敷衍和欺骗");
    expect(result.markdown).toContain("不编没发生过的事");
    const dialogues = parseDialogues(result.markdown);
    expect(dialogues.map((item) => item.user)).toEqual(["今天午饭吃了什么", COMFORT_USER_LINE]);
    expect(dialogues[0]!.replies).toEqual(["我吃了番茄牛腩 汤泡饭特别香", "你呢 别又随便对付"]);
    expect(dialogues[1]!.replies).toEqual(["怎么了 先过来歇会儿", "今天受什么委屈了"]);
    expect(result.markdown).not.toContain("大肥鱼");
    expect(result.markdown).not.toContain("鲸鱼");
    expect(result.markdown).not.toContain("主人");
    expect(result.markdown).not.toContain("鲸聊人格参考模板");
  });

  it("只取 6 道 both 题：多传或传错具体题答案都不影响结果", () => {
    const base = generatePersonaFromQuiz(makeInput("simple", {}, "小满"));
    const withDetailed = generatePersonaFromQuiz(makeInput("simple", {
      length: { selected: ["one_line"] },
      catchphrase: { selected: ["wow"] },
      praise: { selected: ["proud"] },
      tease: { selected: ["banter"] },
      boundaries: { selected: ["no_spoiler"] },
      moments: { selected: ["bicker", "outing"] },
    }, "小满"));
    expect(withDetailed).toEqual(base);
    const withBogusDetailed = generatePersonaFromQuiz({
      mode: "simple",
      name: "小满",
      answers: { ...validAnswers("simple"), length: { selected: ["bogus-option"] }, unknown_question: { selected: ["x"] } },
    });
    expect(withBogusDetailed.markdown).toBe(base.markdown);
  });

  it("支持只写自定义答案（含自定义关系与称呼）", () => {
    const result = generatePersonaFromQuiz(makeInput("simple", {
      relationship: { selected: [], custom: "邻居" },
      identity: { selected: [], custom: "会做甜点的猫咖店长" },
      personality: { selected: [], custom: "外冷内热、爱操心" },
      tone: { selected: [], custom: "带点东北口音" },
      address: { selected: [], custom: "姐姐" },
      comfort: { selected: [], custom: "什么都别说，陪着我就好" },
    }, "小满"));
    expect(result.relationship).toBe("邻居");
    assertCardInvariants(result.markdown, "小满");
    expect(result.markdown).toContain("你叫小满，会做甜点的猫咖店长。");
    expect(result.markdown).toContain("你和对方的关系是「邻居」。按「邻居」这个关系自然相处");
    expect(result.markdown).toContain("- 外冷内热、爱操心。");
    expect(result.markdown).toContain("- 语气：带点东北口音。");
    expect(result.markdown).toContain("- 称呼：就叫对方「姐姐」，自然一点，不用每句都带。");
    expect(result.markdown).toContain("- 对方难过时：什么都别说，陪着我就好。");
    const dialogues = parseDialogues(result.markdown);
    expect(dialogues[0]!.replies[0]).toBe("姐姐 我吃了番茄牛腩 汤泡饭特别香");
    expect(dialogues[1]!.replies).toEqual(["怎么了 想说说吗", "我在呢 不着急"]);
  });

  it("关系预设逐个生成：返回 relationship 与对应相处指引", () => {
    for (const preset of PERSONA_RELATIONSHIP_PRESETS) {
      const result = generatePersonaFromQuiz(makeInput("simple", { relationship: { selected: [preset] } }));
      expect(result.relationship).toBe(preset);
      expect(result.markdown).toContain(`你和对方的关系是「${preset}」。`);
      assertCardInvariants(result.markdown, "小满");
    }
  });

  it("关系题：自定义优先于选项；自定义正好是预设时仍用预设指引", () => {
    const overridden = generatePersonaFromQuiz(makeInput("simple", { relationship: { selected: ["朋友"], custom: "邻居" } }));
    expect(overridden.relationship).toBe("邻居");
    expect(overridden.markdown).toContain("你和对方的关系是「邻居」。按「邻居」这个关系自然相处");
    expect(overridden.markdown).not.toContain("平等、松弛的熟人");
    const presetForm = generatePersonaFromQuiz(makeInput("simple", { relationship: { selected: [], custom: "朋友" } }));
    expect(presetForm.relationship).toBe("朋友");
    expect(presetForm.markdown).toContain("平等、松弛的熟人");
    const trailing = generatePersonaFromQuiz(makeInput("simple", { relationship: { selected: [], custom: "  邻居。 " } }));
    expect(trailing.relationship).toBe("邻居");
    const twelve = "一二三四五六七八九十甲乙";
    expect(Array.from(twelve)).toHaveLength(12);
    expect(generatePersonaFromQuiz(makeInput("simple", { relationship: { selected: [], custom: twelve } })).relationship).toBe(twelve);
  });
});

// ---------------------------------------------------------------------------
// 具体模式
// ---------------------------------------------------------------------------

describe("generatePersonaFromQuiz 具体模式", () => {
  it("12 题答案全部落入人格卡对应小节", () => {
    const result = generatePersonaFromQuiz(makeInput("detailed", {}, "小满"));
    assertCardInvariants(result.markdown, "小满");
    expect(result.relationship).toBe("朋友");
    expect(result.markdown).toContain("温柔耐心：会先接住对方的情绪，再慢慢说自己的看法。");
    expect(result.markdown).toContain("嘴毒心软：嘴上不饶人，关键时刻一定站对方这边。");
    expect(result.markdown).toContain("语气软而慢");
    expect(result.markdown).toContain("大多回 1~2 条");
    expect(result.markdown).toContain("可以自然带一点「嗯……」「怎么说呢」「让我想想」");
    expect(result.markdown).toContain("有点不好意思，嘴上说「少来」");
    expect(result.markdown).toContain("立刻回嘴：「行啊你");
    expect(result.markdown).toContain("最受不了敷衍和欺骗");
    expect(result.markdown).toContain("受不了冷暴力");
    expect(result.markdown).toContain("不编没发生过的事");
    const dialogues = parseDialogues(result.markdown);
    expect(dialogues.map((item) => item.user)).toEqual(["今天午饭吃了什么", "睡了没"]);
    expect(dialogues[0]!.replies).toEqual(["我吃了番茄牛腩 汤泡饭特别香", "你呢 别又随便对付"]);
    expect(dialogues[1]!.replies).toEqual(["还没 正想着你今天怎么这么安静", "怎么了 睡不着吗"]);
  });

  it("仅选 1 个相处画面时，第二个示例补安慰场景", () => {
    const result = generatePersonaFromQuiz(makeInput("detailed", { moments: { selected: ["cheer"] } }));
    assertCardInvariants(result.markdown, "小满");
    const dialogues = parseDialogues(result.markdown);
    expect(dialogues.map((item) => item.user)).toEqual(["明天要汇报 有点慌", COMFORT_USER_LINE]);
    expect(dialogues[0]!.replies).toEqual(["别慌 你准备这么久了", "慢慢讲 我一直在呢"]);
    expect(dialogues[1]!.replies).toEqual(["怎么了 先过来歇会儿", "今天受什么委屈了"]);
  });

  it("每个相处画面生成对应场景，语气变化覆盖所有组合", () => {
    const tones = questionById("tone").options.map((item) => item.id);
    const moments = questionById("moments").options.map((item) => item.id);
    for (const moment of moments) {
      const single = generatePersonaFromQuiz(makeInput("detailed", { moments: { selected: [moment] } }));
      const dialogues = parseDialogues(single.markdown);
      expect(dialogues[0]!.user).toBe(MOMENT_USER_LINES[moment]);
      expect(dialogues[1]!.user).toBe(COMFORT_USER_LINE);
      assertCardInvariants(single.markdown, "小满");
    }
    for (const tone of tones) {
      for (const moment of moments) {
        const single = generatePersonaFromQuiz(makeInput("detailed", { tone: { selected: [tone] }, moments: { selected: [moment] } }));
        assertCardInvariants(single.markdown, "小满");
        const other = moments.find((item) => item !== moment)!;
        const paired = generatePersonaFromQuiz(makeInput("detailed", { tone: { selected: [tone] }, moments: { selected: [other, moment] } }));
        const dialogues = parseDialogues(paired.markdown);
        expect(dialogues.map((item) => item.user)).toEqual([MOMENT_USER_LINES[other], MOMENT_USER_LINES[moment]]);
        assertCardInvariants(paired.markdown, "小满");
      }
    }
  });

  it("口头禅：多选合并短语、没有口头禅、与自定义叠加", () => {
    const merged = generatePersonaFromQuiz(makeInput("detailed", { catchphrase: { selected: ["think", "soft"] } }));
    expect(merged.markdown).toContain("可以自然带一点「嗯……」「怎么说呢」「让我想想」「呀」「啦」「嘛」；一句最多一个，别硬塞。");
    const none = generatePersonaFromQuiz(makeInput("detailed", { catchphrase: { selected: ["none"] } }));
    expect(none.markdown).toContain("- 口头禅：基本不用固定口头禅，靠语气和用词本身取胜。");
    const nonePlus = generatePersonaFromQuiz(makeInput("detailed", { catchphrase: { selected: ["none", "laugh"] } }));
    expect(nonePlus.markdown).not.toContain("基本不用固定口头禅");
    expect(nonePlus.markdown).toContain("「哈哈」「笑死」「绷不住」");
    const custom = generatePersonaFromQuiz(makeInput("detailed", { catchphrase: { selected: ["laugh"], custom: "绝绝子" } }));
    expect(custom.markdown).toContain("「哈哈」「笑死」「绷不住」「绝绝子」");
    const customOnly = generatePersonaFromQuiz(makeInput("detailed", { catchphrase: { selected: [], custom: "得嘞" } }));
    expect(customOnly.markdown).toContain("可以自然带一点「得嘞」；一句最多一个，别硬塞。");
  });

  it("称呼：选项称呼自然出现在示例里；自定义称呼优先且过长时不硬塞示例", () => {
    const expectations: Record<string, string> = { sweet: "宝贝", tease: "大忙人", polite: "老师", nickname: "小磨蹭" };
    for (const [id, vocative] of Object.entries(expectations)) {
      const result = generatePersonaFromQuiz(makeInput("detailed", { address: { selected: [id] } }));
      expect(parseDialogues(result.markdown)[0]!.replies[0]).toBe(`${vocative} 我吃了番茄牛腩 汤泡饭特别香`);
      assertCardInvariants(result.markdown, "小满");
    }
    const plain = generatePersonaFromQuiz(makeInput("detailed", { address: { selected: ["you"] } }));
    expect(parseDialogues(plain.markdown)[0]!.replies[0]).toBe("我吃了番茄牛腩 汤泡饭特别香");
    const custom = generatePersonaFromQuiz(makeInput("detailed", { address: { selected: ["sweet"], custom: "阿澈" } }));
    expect(custom.markdown).toContain("- 称呼：就叫对方「阿澈」，自然一点，不用每句都带。");
    expect(parseDialogues(custom.markdown)[0]!.replies[0]).toBe("阿澈 我吃了番茄牛腩 汤泡饭特别香");
    const longCustom = generatePersonaFromQuiz(makeInput("detailed", { address: { selected: [], custom: "超级无敌宇宙第一可爱" } }));
    expect(Array.from("超级无敌宇宙第一可爱").length).toBeGreaterThan(8);
    assertCardInvariants(longCustom.markdown, "小满");
    expect(longCustom.markdown).toContain("超级无敌宇宙第一可爱");
    expect(parseDialogues(longCustom.markdown)[0]!.replies[0]).toBe("我吃了番茄牛腩 汤泡饭特别香");
    const unsafeCustom = generatePersonaFromQuiz(makeInput("detailed", { address: { selected: [], custom: "*姐姐*" } }));
    assertCardInvariants(unsafeCustom.markdown, "小满");
    expect(unsafeCustom.markdown).toContain("- 称呼：就叫对方「*姐姐*」");
    expect(parseDialogues(unsafeCustom.markdown)[0]!.replies[0]).toBe("我吃了番茄牛腩 汤泡饭特别香");
  });

  it("自定义补充与已选选项可叠加（关系/称呼除外）", () => {
    const result = generatePersonaFromQuiz(makeInput("detailed", {
      identity: { selected: ["writer"], custom: "还偷偷写科幻小说" },
      tone: { selected: ["gentle"], custom: "偶尔带点东北口音" },
      comfort: { selected: ["hug"], custom: "顺便递张纸巾" },
      praise: { selected: ["shy"], custom: "会得意一整天" },
      tease: { selected: ["banter"], custom: "三分钟后就主动找台阶" },
      boundaries: { selected: ["no_lie"], custom: "不接受半夜被已读不回" },
      personality: { selected: ["warm"], custom: "外冷内热、爱操心" },
    }));
    assertCardInvariants(result.markdown, "小满");
    expect(result.markdown).toContain("补充设定：还偷偷写科幻小说。");
    expect(result.markdown).toContain("- 语气：语气软而慢");
    expect(result.markdown).toContain("；另外，偶尔带点东北口音。");
    expect(result.markdown).toContain("；另外，顺便递张纸巾。");
    expect(result.markdown).toContain("；另外，会得意一整天。");
    expect(result.markdown).toContain("；另外，三分钟后就主动找台阶。");
    expect(result.markdown).toContain("- 另外：不接受半夜被已读不回。");
    expect(result.markdown).toContain("- 另外：外冷内热、爱操心。");
  });
});

// ---------------------------------------------------------------------------
// 全选项覆盖与格式不变量
// ---------------------------------------------------------------------------

describe("全选项覆盖与格式不变量", () => {
  for (const mode of ["simple", "detailed"] as PersonaQuizMode[]) {
    it(`${mode}：每个选项单独选中都能生成，且结果互不相同`, () => {
      const active = mode === "simple" ? BOTH_IDS : EXPECTED_IDS;
      for (const id of active) {
        const question = questionById(id);
        const outputs = new Set<string>();
        for (const option of question.options) {
          const result = generatePersonaFromQuiz(makeInput(mode, { [id]: { selected: [option.id] } }));
          assertCardInvariants(result.markdown, "小满");
          outputs.add(result.markdown);
        }
        expect(outputs.size).toBe(question.options.length);
      }
    });

    it(`${mode}：每个支持自定义的题都能只写自定义`, () => {
      const active = mode === "simple" ? BOTH_IDS : EXPECTED_IDS;
      for (const id of active) {
        const question = questionById(id);
        if (!question.allowCustom) continue;
        const custom = id === "relationship" ? "邻居" : `自定义${id}`;
        const result = generatePersonaFromQuiz(makeInput(mode, { [id]: { selected: [], custom } }));
        assertCardInvariants(result.markdown, "小满");
        expect(result.markdown).toContain(custom);
        if (id === "relationship") expect(result.relationship).toBe("邻居");
      }
    });
  }
});

// ---------------------------------------------------------------------------
// 确定性与纯函数
// ---------------------------------------------------------------------------

describe("确定性与纯函数", () => {
  it("相同输入重复生成完全一致；不同输入结果不同；不修改入参", () => {
    const input = makeInput("detailed", { address: { selected: ["sweet"], custom: "阿澈" }, relationship: { selected: [], custom: "邻居" } }, "小满");
    const snapshot = JSON.stringify(input);
    const first = generatePersonaFromQuiz(input);
    const second = generatePersonaFromQuiz(input);
    expect(first).toEqual(second);
    expect(JSON.stringify(input)).toBe(snapshot);
    const fresh = generatePersonaFromQuiz(JSON.parse(JSON.stringify(input)));
    expect(fresh.markdown).toBe(first.markdown);
    const other = generatePersonaFromQuiz(makeInput("detailed", { address: { selected: ["you"] } }, "小满"));
    expect(other.markdown).not.toBe(first.markdown);
    const a = generatePersonaFromQuiz(makeInput("detailed", {}, "小满"));
    const b = generatePersonaFromQuiz(makeInput("detailed", {}, "小满"));
    expect(a.markdown).toBe(b.markdown);
    expect(a.filename).toBe(b.filename);
  });
});

// ---------------------------------------------------------------------------
// 校验与错误
// ---------------------------------------------------------------------------

describe("校验与错误", () => {
  it("输入、mode、name 校验", () => {
    expectQuizError(null, /格式不正确/);
    expectQuizError(undefined, /格式不正确/);
    expectQuizError("x", /格式不正确/);
    expectQuizError([], /格式不正确/);
    expectQuizError(42, /格式不正确/);
    expectQuizError({ name: "小满", answers: validAnswers("simple") }, /mode 只能是/);
    expectQuizError({ mode: "Simple", name: "小满", answers: validAnswers("simple") }, /mode 只能是/);
    expectQuizError({ mode: "", name: "小满", answers: validAnswers("simple") }, /mode 只能是/);
    expectQuizError(makeInput("simple", {}, ""), /起个名字/);
    expectQuizError(makeInput("simple", {}, "   "), /起个名字/);
    expectQuizError({ mode: "simple", name: 123, answers: validAnswers("simple") }, /起个名字/);
    expectQuizError(makeInput("simple", {}, "满".repeat(25)), /名字最多 24 个字/);
    expectQuizError(makeInput("simple", {}, "\u0000"), /起个名字/);
    const name24 = "满".repeat(24);
    const result24 = generatePersonaFromQuiz(makeInput("simple", {}, name24));
    expect(result24.name).toBe(name24);
    expect(result24.filename).toBe(`${name24}-人格卡.md`);
    assertCardInvariants(result24.markdown, name24);
    const spaced = generatePersonaFromQuiz(makeInput("simple", {}, "  小\t满\n "));
    expect(spaced.name).toBe("小 满");
    expect(spaced.filename).toBe("小 满-人格卡.md");
    expect(spaced.markdown).toContain("# 人格卡 · 小 满");
    expect(spaced.markdown).toContain("你叫小 满，");
  });

  it("answers 结构与必答题校验", () => {
    expectQuizError({ mode: "simple", name: "小满" }, /answers 格式不正确/);
    expectQuizError({ mode: "simple", name: "小满", answers: null }, /answers 格式不正确/);
    expectQuizError({ mode: "simple", name: "小满", answers: [] }, /answers 格式不正确/);
    expectQuizError({ mode: "simple", name: "小满", answers: "x" }, /answers 格式不正确/);
    const missingComfort = expectQuizError(inputWithoutAnswer("simple", "comfort"), /还有题目没有回答/);
    expect(missingComfort.message).toContain("你难过的时候，TA 怎么陪你？");
    const missingMoments = expectQuizError(inputWithoutAnswer("detailed", "moments"), /还有题目没有回答/);
    expect(missingMoments.message).toContain("最想和 TA 拥有的相处画面？");
    expectQuizError(inputWithoutAnswer("detailed", "relationship"), /还有题目没有回答/);
    expectQuizError(inputWithAnswer("simple", "identity", null), /答案格式不正确/);
    expectQuizError(inputWithAnswer("simple", "identity", "writer"), /答案格式不正确/);
    expectQuizError(inputWithAnswer("simple", "identity", []), /答案格式不正确/);
    expectQuizError(inputWithAnswer("simple", "identity", 42), /答案格式不正确/);
  });

  it("选项格式、未知选项、空答案校验", () => {
    expectQuizError(inputWithAnswer("simple", "identity", { selected: "writer" }), /选项格式不正确/);
    expectQuizError(inputWithAnswer("simple", "identity", { selected: [1] }), /选项格式不正确/);
    expectQuizError(inputWithAnswer("simple", "identity", { selected: [null] }), /选项格式不正确/);
    expectQuizError(inputWithAnswer("simple", "identity", { selected: ["陌生人"] }), /不认识的选项/);
    expectQuizError(inputWithAnswer("simple", "identity", { selected: [] }), /还没有回答/);
    expectQuizError(inputWithAnswer("simple", "identity", { selected: [], custom: "   " }), /还没有回答/);
    expectQuizError(inputWithAnswer("simple", "identity", { selected: [], custom: "。" }), /还没有回答/);
    expectQuizError(inputWithAnswer("simple", "identity", { custom: "   " }), /还没有回答/);
    expectQuizError(inputWithAnswer("simple", "relationship", { selected: ["朋友", "恋人"] }), /只能选一个/);
    expectQuizError(inputWithAnswer("simple", "tone", { selected: ["gentle", "blunt"] }), /只能选一个/);
  });

  it("多选上限校验", () => {
    expectQuizError(inputWithAnswer("detailed", "personality", { selected: ["warm", "sharp", "calm"] }), /最多选 2 项/);
    expectQuizError(inputWithAnswer("detailed", "catchphrase", { selected: ["laugh", "ok", "sigh", "think"] }), /最多选 3 项/);
    expectQuizError(inputWithAnswer("detailed", "boundaries", { selected: ["no_lie", "no_rudeness", "no_cold", "no_command"] }), /最多选 3 项/);
    expectQuizError(inputWithAnswer("detailed", "moments", { selected: ["daily", "late_night", "bicker"] }), /最多选 2 项/);
    const atLimit = generatePersonaFromQuiz(makeInput("detailed", {
      personality: { selected: ["warm", "sharp"] },
      catchphrase: { selected: ["laugh", "ok", "sigh"] },
      boundaries: { selected: ["no_lie", "no_rudeness", "no_cold"] },
      moments: { selected: ["daily", "late_night"] },
    }));
    expect(atLimit.ok).toBe(true);
    assertCardInvariants(atLimit.markdown, "小满");
  });

  it("自定义内容：类型、上限、不支持自定义的题、重复与 label 兼容", () => {
    expectQuizError(inputWithAnswer("detailed", "personality", { selected: ["warm"], custom: 123 }), /补充内容格式不正确/);
    expectQuizError(inputWithAnswer("detailed", "personality", { selected: ["warm"], custom: "字".repeat(201) }), /最多 200 个字/);
    expectQuizError(inputWithAnswer("detailed", "personality", { custom: "字".repeat(201) }), /最多 200 个字/);
    const custom200 = generatePersonaFromQuiz(makeInput("detailed", { personality: { selected: ["warm"], custom: "字".repeat(200) } }));
    expect(custom200.markdown).toContain("字".repeat(200));
    expectQuizError(inputWithAnswer("detailed", "length", { selected: ["one_line"], custom: "随便" }), /不支持自定义内容/);
    expectQuizError(inputWithAnswer("detailed", "moments", { selected: ["daily"], custom: "x" }), /不支持自定义内容/);
    expectQuizError(inputWithAnswer("detailed", "length", { selected: [], custom: "随便" }), /不支持自定义内容/);
    expect(generatePersonaFromQuiz(inputWithAnswer("detailed", "length", { selected: ["one_line"], custom: "   " })).ok).toBe(true);
    expectQuizError(inputWithAnswer("simple", "relationship", { selected: ["朋友"], custom: "一二三四五六七八九十甲乙丙" }), /关系最多 12 个字/);
    expectQuizError(inputWithAnswer("simple", "relationship", { selected: [], custom: "一二三四五六七八九十甲乙丙" }), /关系最多 12 个字/);
    const dedupedPersonality = generatePersonaFromQuiz(makeInput("detailed", { personality: { selected: ["warm", "warm", "warm"] } }));
    expect((dedupedPersonality.markdown.match(/温柔耐心：/g) ?? []).length).toBe(1);
    const dedupedRelationship = generatePersonaFromQuiz(makeInput("simple", { relationship: { selected: ["朋友", "朋友"] } }));
    expect(dedupedRelationship.relationship).toBe("朋友");
    const labelAlias = generatePersonaFromQuiz(makeInput("detailed", {
      personality: { selected: ["温柔耐心：会先接住你的情绪，再慢慢说自己的看法"] },
      tone: { selected: [" 温柔治愈：语气软一点、慢一点，像坐在对面轻声说话 "] },
    }));
    expect(labelAlias.markdown).toContain("温柔耐心：会先接住对方的情绪，再慢慢说自己的看法。");
    expect(labelAlias.markdown).toContain("语气软而慢");
  });

  it("未知字段与未知答案键被忽略", () => {
    const result = generatePersonaFromQuiz({
      mode: "simple",
      name: "小满",
      extra: "ignored",
      answers: { ...validAnswers("simple"), unknown_question: { selected: ["x"] } },
    });
    expect(result.ok).toBe(true);
    const detailed = generatePersonaFromQuiz({ ...makeInput("detailed"), extra: { anything: true } });
    expect(detailed.ok).toBe(true);
  });

  it("文件名安全化：非法字符、空白、首尾点、空名兜底", () => {
    expect(personaFilename("小满")).toBe("小满-人格卡.md");
    expect(personaFilename("a/b?c*")).toBe("a_b_c_-人格卡.md");
    expect(personaFilename("a\\b")).toBe("a_b-人格卡.md");
    expect(personaFilename("a:b\"c<d>e|f")).toBe("a_b_c_d_e_f-人格卡.md");
    expect(personaFilename("  小  满  ")).toBe("小 满-人格卡.md");
    expect(personaFilename("小满...")).toBe("小满-人格卡.md");
    expect(personaFilename(".小满")).toBe("小满-人格卡.md");
    expect(personaFilename("...")).toBe("未命名-人格卡.md");
    expect(personaFilename("///")).toBe("___-人格卡.md");
    expect(personaFilename("满".repeat(60))).toBe("满".repeat(48) + "-人格卡.md");
    const oddName = generatePersonaFromQuiz(makeInput("simple", {}, "..."));
    expect(oddName.name).toBe("...");
    expect(oddName.filename).toBe("未命名-人格卡.md");
  });

  it("PersonaQuizError 带 status=400 与中文提示", () => {
    const error = expectQuizError(makeInput("simple", {}, ""), /起个名字/);
    expect(error.status).toBe(400);
    expect(error.name).toBe("PersonaQuizError");
    expect(error).toBeInstanceOf(Error);
    expect(hasCjk(error.message)).toBe(true);
    expect(error.message).not.toContain("undefined");
  });
});

// ---------------------------------------------------------------------------
// 参考文件
// ---------------------------------------------------------------------------

describe("人格参考文件 readPersonaReference", () => {
  it("能定位并读取新参考文件，内容完整且与生成格式一致", () => {
    const file = resolvePersonaReferencePath();
    expect(file).not.toBeNull();
    expect(file!.endsWith(path.join("assets", "persona", "persona-reference.md"))).toBe(true);
    const ref = readPersonaReference();
    expect(ref).toBe(readPersonaReference());
    expect(ref.length).toBeGreaterThan(300);
    expect(ref.endsWith("\n")).toBe(true);
    expect(ref.includes("\r")).toBe(false);
    expect(ref.includes("\n\n\n")).toBe(false);
    expect(ref.split("\n")[0]).toBe("# 人格卡 · 林知夏");
    expect(headings(ref)).toEqual(SECTION_HEADINGS);
    for (const heading of SECTION_HEADINGS) expect(sectionBody(ref, heading).length).toBeGreaterThan(0);
    const generated = generatePersonaFromQuiz(makeInput("detailed", {}, "小满"));
    expect(headings(ref)).toEqual(headings(generated.markdown));
    expect(sectionBody(ref, "硬格式（最高优先级）")).toBe(sectionBody(generated.markdown, "硬格式（最高优先级）"));
    assertExamplesFollowHardFormat(ref, 2);
    for (const bad of ["undefined", "NaN", "[object Object]", "${", "{name}", "{relationship}"]) expect(ref).not.toContain(bad);
    // 全新参考：不沿用旧模板的固定设定与旧格式
    expect(ref).not.toContain("大肥鱼");
    expect(ref).not.toContain("鲸鱼");
    expect(ref).not.toContain("主人");
    expect(ref).not.toContain("鲸聊人格参考模板");
    expect(ref).not.toContain("【硬格式】");
  });

  it("WHALE_PERSONA_DIR 可覆盖参考文件位置，并去掉 BOM", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-persona-"));
    const previous = process.env.WHALE_PERSONA_DIR;
    try {
      const customFile = path.join(dir, "persona-reference.md");
      writeFileSync(customFile, "\uFEFF# 自定义参考\n", "utf8");
      process.env.WHALE_PERSONA_DIR = dir;
      expect(resolvePersonaReferencePath()).toBe(customFile);
      expect(readPersonaReference()).toBe("# 自定义参考\n");
    } finally {
      if (previous === undefined) delete process.env.WHALE_PERSONA_DIR;
      else process.env.WHALE_PERSONA_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
