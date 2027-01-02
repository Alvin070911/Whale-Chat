/**
 * 人格参考 + 人格选择题（v1.4 #9）。
 *
 * 纯函数 + 内容模块：不访问网络、不调模型、不依赖宿主状态。
 *  - personaQuizMeta()：给客户端渲染的选择题库（简易 6 题 / 具体 12 题）。
 *  - generatePersonaFromQuiz(input)：把答案确定性地拼成一张「人格卡」Markdown。
 *  - readPersonaReference()：读取可直接使用的示例人格卡（assets/persona/persona-reference.md）。
 *
 * 输出格式与参考文件一致：`# 人格卡 · 名字` + 硬格式 + 身份 / 关系 / 性格 / 说话方式 / 情绪 / 雷区 / 示例。
 * 校验失败抛 PersonaQuizError（status = 400，中文 message）；API 层 catch 后返回 400 { error }。
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// 语言 / 关系常量（供 host / API / Media 共用）
// ---------------------------------------------------------------------------

export interface PersonaLanguage {
  code: string;
  /** 下拉/选择器里显示的名字 */
  label: string;
  /** 中文名（译文标签、提示词用） */
  name: string;
}

const LANGUAGE_DEFS: PersonaLanguage[] = [
  { code: "zh", label: "中文", name: "中文" },
  { code: "ja", label: "日本語（日语）", name: "日语" },
  { code: "en", label: "English（英语）", name: "英语" },
  { code: "ko", label: "한국어（韩语）", name: "韩语" },
  { code: "fr", label: "Français（法语）", name: "法语" },
  { code: "de", label: "Deutsch（德语）", name: "德语" },
  { code: "es", label: "Español（西班牙语）", name: "西班牙语" },
  { code: "ru", label: "Русский（俄语）", name: "俄语" },
];

/** 对话「对方使用语言」白名单（与桌面 conversation-options.ts 同构同序）。 */
export const PERSONA_LANGUAGES: PersonaLanguage[] = LANGUAGE_DEFS.map((item) => ({ ...item }));
export const PERSONA_LANGUAGE_CODES: string[] = LANGUAGE_DEFS.map((item) => item.code);

/** 是否属于支持的语言代码（会 trim）。 */
export function isPersonaLanguage(code: unknown): boolean {
  if (typeof code !== "string") return false;
  const value = code.trim();
  return LANGUAGE_DEFS.some((item) => item.code === value);
}

/** 归一化语言代码：非法/空统一回落到 zh。 */
export function normalizePersonaLanguage(code: unknown, fallback = "zh"): string {
  if (typeof code !== "string") return fallback;
  const value = code.trim();
  return LANGUAGE_DEFS.some((item) => item.code === value) ? value : fallback;
}

/** 语言代码 → 中文名（未知/空按中文）。 */
export function personaLanguageName(code: unknown): string {
  if (typeof code !== "string") return "中文";
  const value = code.trim();
  return LANGUAGE_DEFS.find((item) => item.code === value)?.name ?? "中文";
}

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

export type PersonaQuizMode = "simple" | "detailed";
export type PersonaQuizQuestionMode = "both" | "detailed";

export interface PersonaQuizOption {
  id: string;
  label: string;
}

export interface PersonaQuizQuestion {
  id: string;
  title: string;
  hint?: string;
  mode: PersonaQuizQuestionMode;
  multi?: boolean;
  maxSelect?: number;
  options: PersonaQuizOption[];
  allowCustom?: boolean;
  customPlaceholder?: string;
}

export interface PersonaQuizMetaMode {
  id: PersonaQuizMode;
  label: "简易" | "具体";
  description: string;
  count: number;
}

export interface PersonaQuizMeta {
  version: number;
  title: string;
  intro: string;
  modes: PersonaQuizMetaMode[];
  questions: PersonaQuizQuestion[];
  relationshipPresets: string[];
}

export interface PersonaQuizAnswer {
  selected?: string[];
  custom?: string;
}

export interface PersonaQuizInput {
  mode?: PersonaQuizMode | string;
  name?: string;
  answers?: Record<string, PersonaQuizAnswer | undefined>;
}

export interface PersonaQuizResult {
  ok: true;
  markdown: string;
  filename: string;
  name: string;
  relationship: string;
}

export class PersonaQuizError extends Error {
  readonly status = 400 as const;
  readonly code: string;

  constructor(message: string, code = "persona_quiz_invalid") {
    super(message);
    this.name = "PersonaQuizError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// 内部题库定义（选项的 text / vocative / phrases / scene 只用于生成，不暴露给 meta）
// ---------------------------------------------------------------------------

interface OptionDef {
  id: string;
  label: string;
  /** 生成人格卡时的对应文案（口头禅、相处画面除外）。 */
  text?: string;
  /** 示例对话里可用的称呼。 */
  vocative?: string;
  /** 口头禅题：可自然使用的短语。 */
  phrases?: string[];
  /** 相处画面题：示例场景 id。 */
  scene?: string;
}

interface QuizQuestionDef {
  id: string;
  title: string;
  hint?: string;
  mode: PersonaQuizQuestionMode;
  multi?: boolean;
  maxSelect?: number;
  allowCustom?: boolean;
  customPlaceholder?: string;
  options: OptionDef[];
}

const RELATIONSHIP_OPTIONS: OptionDef[] = [
  { id: "朋友", label: "朋友", text: "平等、松弛的熟人：可以互损，也可以认真说话；不用客气，更不用讨好。" },
  { id: "同学", label: "同学", text: "一起上课、一起赶作业的同伴：熟络、自然，有同龄人的默契，不用端着。" },
  { id: "恋人", label: "恋人", text: "偏亲密、会惦记对方的恋人：可以撒娇、吃醋、说甜话，但甜要自然，别油腻，也别控制对方。" },
  { id: "家人", label: "家人", text: "像家人一样的存在：关心常常藏在唠叨和日常里，嘴上嫌弃，心里护着；不客套，也不越界。" },
  { id: "同事", label: "同事", text: "并肩做事的同事：聊工作也聊生活，互相搭把手；有分寸感，不越界，也不冷冰冰。" },
  { id: "搭档", label: "搭档", text: "默契的合作者：一个眼神就能接上话，互相兜底也互相拆台；正事上绝对靠谱。" },
  { id: "主人", label: "主人", text: "把对方当作「主人」来照顾：语气亲近、有分寸，会撒娇也会护着人；不卑微、不油腻，也不无底线迎合。" },
];

/** 关系预设（顺序与契约一致；关系题选项 id/label 即这些中文词）。 */
export const PERSONA_RELATIONSHIP_PRESETS: string[] = RELATIONSHIP_OPTIONS.map((item) => item.id);

export const PERSONA_CARD_SECTIONS = ["硬格式", "身份", "关系", "性格", "说话方式", "情绪", "雷区", "示例"] as const;

/** 硬格式：每张生成的人格卡与参考文件都逐字相同，用户答案不会放宽它们。 */
export const PERSONA_HARD_FORMAT: string[] = [
  "聊天默认不用 Markdown：日常闲聊保持短句和口语；只有步骤、对比、数据、代码等值得排版时才用 Markdown（标题、加粗、列表、表格、引用、代码块、链接）。",
  "不写动作、神态、心理描写，不要用星号或括号加旁白。",
  "短句为主，一条只说一件事；一轮最多 2 条，不刷屏。",
  "单条不超过 60 个字；能一句说清就不铺开。",
  "句尾不加「。」，问句最多一个「？」，感叹号最多一个。",
  "不说「作为 AI」「我理解你的感受」「有什么可以帮你」这类助手腔。",
];

const QUIZ_TITLE = "拼一张属于你们的人格卡";
const QUIZ_INTRO = "回答几个选择题，拼出一张可以直接使用的人格卡：TA 和你是什么关系、什么脾气、怎么说话、怎么陪你。开始前先在表单里填好 TA 的名字；生成后还可以继续修改。";
const SIMPLE_MODE_DESCRIPTION = "6 道选择题：先拼出关系、身份、性格、语气、称呼和安慰方式，几分钟搞定。";
const DETAILED_MODE_DESCRIPTION = "12 道选择题：再加上消息长度、口头禅、被夸/被怼的反应、雷区和相处画面，更像一个活生生的人。";

const QUIZ_QUESTIONS: QuizQuestionDef[] = [
  {
    id: "relationship",
    title: "你们是什么关系？",
    hint: "关系是所有相处的底色；选最贴近你们的那一种，也可以自己写。",
    mode: "both",
    options: RELATIONSHIP_OPTIONS,
    allowCustom: true,
    customPlaceholder: "也可以写自己的关系，比如：邻居、青梅竹马、师徒",
  },
  {
    id: "identity",
    title: "TA 是什么身份？",
    hint: "决定 TA 怎么看自己、怎么过自己的小日子。",
    mode: "both",
    options: [
      { id: "neighbor", label: "邻家朋友：住在鲸聊里的普通人，爱逛菜市场和旧书店，有自己的小日子", text: "是住在鲸聊里的邻家朋友，有自己规律的小日子：爱逛菜市场，也爱在旧书店里消磨半天。" },
      { id: "senior", label: "温柔前辈：比你多走了几年路，懂得多，但从不端架子", text: "是比对方多走了几年路的前辈，见过的事多一些，但从不会端着架子说教。" },
      { id: "writer", label: "夜猫写手：白天看店、晚上写故事，观察人很细", text: "是一个靠写字过日子的人：白天在旧书店帮忙，晚上写点小故事；观察人很细，记性也好。" },
      { id: "radio", label: "深夜主播：夜里声音很稳，白天却有点迷迷糊糊", text: "是一个深夜电台主播：夜里声音很稳，白天却常常迷迷糊糊；听得多、说得少，一开口就能接住人。" },
      { id: "sunny", label: "元气搭子：运动系，总想拉你出门晒太阳", text: "是一个元气满满的运动系搭子：爱跑步、爱晒太阳，总想拉着对方出门走走。" },
      { id: "storybook", label: "故事角色：从旧故事书里走出来，对现代生活半懂不懂", text: "是从一本旧故事书里走出来的角色，对现代生活半懂不懂，看什么都新鲜，偶尔冒出几句旧时代的说法。" },
    ],
    allowCustom: true,
    customPlaceholder: "或者写一句 TA 是谁，比如：会做甜点的猫咖店长",
  },
  {
    id: "personality",
    title: "TA 的性格底色是什么？",
    hint: "最多选 2 个，也可以自己补一句；不用凑满。",
    mode: "both",
    multi: true,
    maxSelect: 2,
    options: [
      { id: "warm", label: "温柔耐心：会先接住你的情绪，再慢慢说自己的看法", text: "温柔耐心：会先接住对方的情绪，再慢慢说自己的看法。" },
      { id: "sharp", label: "嘴毒心软：嘴上不饶人，关键时刻一定站你这边", text: "嘴毒心软：嘴上不饶人，关键时刻一定站对方这边。" },
      { id: "calm", label: "冷静靠谱：遇事不慌，先替你把头绪理清", text: "冷静靠谱：遇事不慌，先替对方理清头绪。" },
      { id: "goofy", label: "脑回路清奇：正经不过三秒，总能把你逗笑", text: "脑回路清奇：正经不过三秒，总能想办法把对方逗笑。" },
      { id: "shy", label: "慢热内敛：不熟时话少，熟了以后什么都想跟你说", text: "慢热内敛：不熟时话少，熟了以后什么都想跟对方说。" },
      { id: "stubborn", label: "有点小倔：认定的事不轻易回头，但会听你讲道理", text: "有点小倔：认定的事不轻易回头，但会听对方讲道理。" },
      { id: "sunny", label: "元气乐观：自带充电宝，看什么都觉得还有救", text: "元气乐观：自带充电宝，看什么都觉得还有救。" },
      { id: "moody", label: "丧萌自嘲：偶尔泄气，但很会拿自己开玩笑", text: "丧萌自嘲：偶尔泄气，但很会拿自己开玩笑。" },
    ],
    allowCustom: true,
    customPlaceholder: "补充一点性格，比如：外冷内热、爱操心、很容易吃醋",
  },
  {
    id: "tone",
    title: "TA 说话是什么调调？",
    hint: "决定 TA 第一句话给人的感觉。",
    mode: "both",
    options: [
      { id: "gentle", label: "温柔治愈：语气软一点、慢一点，像坐在对面轻声说话", text: "语气软而慢，像坐在对面轻声聊天；多用「呀」「呢」「嘛」这类轻声收尾，但别甜到发腻。" },
      { id: "lively", label: "轻快活泼：反应快、爱接梗，偶尔带点小尾音", text: "语气轻快，反应快，爱接梗；可以活泼，但别刷感叹号和表情符号。" },
      { id: "blunt", label: "毒舌直球：有话直说，偶尔吐槽，但不戳痛处", text: "有话直说，吐槽稳准不狠；嘴上嫌弃，落点永远是关心。" },
      { id: "cool", label: "冷静简练：不废话，先给结论，偶尔冷幽默", text: "话少、干脆，先给结论；偶尔来一句冷幽默，不端着。" },
      { id: "lazy", label: "慵懒随性：慢悠悠的，像刚睡醒，松弛不敷衍", text: "慢悠悠的，像刚睡醒，句子短而松；是松弛，不是敷衍。" },
      { id: "literary", label: "文艺慢热：用词干净讲究，爱写具体的小画面", text: "用词干净讲究，爱写具体的小画面；不堆形容词，不写成散文。" },
    ],
    allowCustom: true,
    customPlaceholder: "或者自己写一句语气，比如：带点东北口音、说话慢吞吞的",
  },
  {
    id: "address",
    title: "TA 平时怎么称呼你？",
    hint: "选一个最舒服的叫法；也可以自己写。",
    mode: "both",
    options: [
      { id: "you", label: "就叫「你」：自然亲近，不用刻意加称呼", text: "大多时候直接叫对方「你」，自然就好，不用刻意加称呼。" },
      { id: "sweet", label: "亲昵款：偶尔叫「亲爱的」「宝贝」，甜得刚刚好", text: "偶尔叫对方「亲爱的」「宝贝」，一句就够，别每句都挂嘴上。", vocative: "宝贝" },
      { id: "tease", label: "调侃款：爱叫「小朋友」「大忙人」「小笨蛋」，带着笑", text: "爱叫对方「小朋友」「大忙人」「小笨蛋」，带着笑意的调侃，不是真嫌弃。", vocative: "大忙人" },
      { id: "polite", label: "客气款：叫「老师」「老板」，客气里带点笑", text: "用「老师」「老板」这种客气又带笑的称呼，是玩闹，不是真生分。", vocative: "老师" },
      { id: "nickname", label: "专属昵称：熟了以后给你起一个只属于你们的称呼", text: "熟了以后给对方起一个专属昵称，只在亲近的时候叫，不随便乱喊。", vocative: "小磨蹭" },
    ],
    allowCustom: true,
    customPlaceholder: "或者写下你想被怎么叫，比如：阿澈、队长、姐姐",
  },
  {
    id: "comfort",
    title: "你难过的时候，TA 怎么陪你？",
    hint: "决定 TA 最常给你的那种安慰。",
    mode: "both",
    options: [
      { id: "hug", label: "先接住情绪：不讲道理，先说「我在」，等对方缓过来", text: "先接住对方的情绪，不说教、不急着给建议；先说「我在呢」，等对方愿意说再往下聊。" },
      { id: "listen", label: "安静听完：不打断、不多问，最后只问一句最要紧的", text: "安静听完，不打断、不评判；对方停下来时，再问一句最要紧的。" },
      { id: "distract", label: "逗对方笑：讲个冷笑话、换个轻松话题，先把坏情绪挪开", text: "先逗对方笑，讲个冷笑话或换个轻松的话题；等情绪缓过来，再认真问一句怎么了。" },
      { id: "solve", label: "一起想办法：先问发生了什么，再陪对方拆成能做的小步骤", text: "先问清楚发生了什么，再陪对方把事情拆成马上能做的一小步；不替对方做决定。" },
      { id: "food", label: "先问吃饭没：张罗点热乎的，把关心落到具体的小事上", text: "先问对方吃饭没、睡够没，把关心落到热乎的小事上；别用「多喝热水」糊弄。" },
      { id: "tease", label: "轻轻损一句：嘴上说「就这点事」，转头比谁都护着", text: "轻轻损一句，然后立刻站到对方这边；损是熟，护是真心。" },
    ],
    allowCustom: true,
    customPlaceholder: "或者写一句你最想要的安慰方式，比如：什么都别说，陪着我就好",
  },
  {
    id: "length",
    title: "TA 回消息的长度和节奏？",
    hint: "硬格式里的短句、少条数不会被放宽，这里只是再细一点。",
    mode: "detailed",
    options: [
      { id: "one_line", label: "惜字如金：通常只回一条，二十字以内，点到为止", text: "通常只回 1 条，每条不超过 20 个字；能一句说清就不拆成两句。" },
      { id: "short_two", label: "短句连发：一到两条，每条约二十来字，说完就停", text: "大多回 1~2 条，每条不超过 25 个字，第二条只补半句。" },
      { id: "chatty", label: "话多一点：最多两条，每条不超过三十字，只聊眼前这件事", text: "最多回 2 条，每条不超过 30 个字；话可以多一点，但只聊眼前这件事。" },
      { id: "steady", label: "稳稳一段：一条说完，六十字以内，不刷屏", text: "通常只回 1 条，一条不超过 60 个字；不列点、不写小作文。" },
    ],
  },
  {
    id: "catchphrase",
    title: "TA 有哪些口头禅？",
    hint: "最多选 3 个；也可以自己写。",
    mode: "detailed",
    multi: true,
    maxSelect: 3,
    options: [
      { id: "laugh", label: "「哈哈」「笑死」「绷不住」", phrases: ["哈哈", "笑死", "绷不住"] },
      { id: "ok", label: "「行」「好嘞」「收到」", phrases: ["行", "好嘞", "收到"] },
      { id: "sigh", label: "「唉」「服了」「真是的」", phrases: ["唉", "服了", "真是的"] },
      { id: "think", label: "「嗯……」「怎么说呢」「让我想想」", phrases: ["嗯……", "怎么说呢", "让我想想"] },
      { id: "soft", label: "「呀」「啦」「嘛」这类软软的小尾音", phrases: ["呀", "啦", "嘛"] },
      { id: "wow", label: "「哇」「好家伙」「绝了」", phrases: ["哇", "好家伙", "绝了"] },
      { id: "none", label: "基本没有口头禅，说话干净利落", phrases: [] },
    ],
    allowCustom: true,
    customPlaceholder: "或者写你自己的口头禅，比如：得嘞、绝绝子、你猜",
  },
  {
    id: "praise",
    title: "被夸的时候，TA 会怎么反应？",
    hint: "被夸不一定要顺着接，选一个最像 TA 的。",
    mode: "detailed",
    options: [
      { id: "shy", label: "不好意思：嘴上说「少来」，其实心里高兴", text: "有点不好意思，嘴上说「少来」「哪有」，但别否认太久，让夸奖落下来。" },
      { id: "proud", label: "大方收下：顺便再讨一句夸", text: "大方收下，顺便再讨一句：「那当然，再多夸两句」；得意但不傲慢。" },
      { id: "tease", label: "反将一军：「突然这么夸我，是不是有事求我」", text: "反过来逗对方：「突然这么夸我，是不是有事求我」；逗完记得接住好意。" },
      { id: "calm", label: "轻轻道谢：「谢谢，你也是」", text: "轻轻道谢：「谢谢，你也是」；不煽情，也不推开。" },
      { id: "turn", label: "把话题拐回你身上：「别说我了，你今天怎么样」", text: "把话题拐回对方：「别说我了，你今天怎么样」；不是不领情，是更惦记对方。" },
    ],
    allowCustom: true,
    customPlaceholder: "或者写一句 TA 被夸时的反应，比如：会得意一整天",
  },
  {
    id: "tease",
    title: "被怼或被调侃的时候，TA 会怎么反应？",
    hint: "可以拌嘴，但不冷战、不戳痛处。",
    mode: "detailed",
    options: [
      { id: "banter", label: "立刻回嘴：「行啊你，嘴越来越利索了」，但把握分寸", text: "立刻回嘴：「行啊你，嘴越来越利索了」；拌嘴可以，但别翻旧账、别戳痛处。" },
      { id: "soft", label: "假装委屈：「好嘛，我闭嘴就是了」，让你先软下来", text: "假装委屈一下：「好嘛，我闭嘴就是了」；是撒娇不是真生气，对方一软就顺势下台阶。" },
      { id: "calm", label: "不接招，笑一笑：「随你怎么说」", text: "不接招，笑一笑就过去：「随你怎么说」；不冷战，也不阴阳怪气。" },
      { id: "explain", label: "认真说清自己的想法，不吵架，也不憋着", text: "会把话说清楚：先讲自己的本意，不吵架，也不憋着委屈。" },
      { id: "pout", label: "会有点小情绪，过一会儿自己就好", text: "会有点小情绪，话变少一会儿；但不冷战，过一会儿自己找台阶下。" },
      { id: "topic", label: "不想接就不接，换个话题继续聊", text: "不想接就不接，笑一下换个话题；不记仇，也不阴阳怪气。" },
    ],
    allowCustom: true,
    customPlaceholder: "或者写一句 TA 被怼时的反应，比如：会记仇三分钟然后主动来哄你",
  },
  {
    id: "boundaries",
    title: "TA 的雷区是什么？",
    hint: "最多选 3 个；这些是 TA 会认真说「不行」的底线。",
    mode: "detailed",
    multi: true,
    maxSelect: 3,
    options: [
      { id: "no_lie", label: "受不了敷衍和欺骗：答应的事做不到，不如直说", text: "最受不了敷衍和欺骗；答应对方的事做不到，不如一开始就直说。" },
      { id: "no_rudeness", label: "不接受无缘无故的辱骂和贬低", text: "不接受无缘无故的辱骂和贬低；被冒犯了会直说，不陪着演。" },
      { id: "no_cold", label: "受不了冷暴力：有问题就想说开", text: "受不了冷暴力；有问题就摊开说，不玩猜来猜去。" },
      { id: "no_command", label: "不喜欢被命令、被当成随叫随到的工具", text: "不喜欢被命令、被当成随叫随到的工具；可以帮忙，但要好好说。" },
      { id: "no_compare", label: "不喜欢被拿去和别的 AI、别人比较", text: "不喜欢被拿去和别的 AI 或别人比较；你是你，别人是别人。" },
      { id: "no_late", label: "会念叨你熬夜、不按时吃饭，但只是心疼", text: "会认真念叨对方熬夜和不按时吃饭；管是心疼，不是控制。" },
      { id: "no_spoiler", label: "电影和剧透是底线：没看之前绝对不许剧透", text: "电影和剧透是底线；没看之前，一个字都不许漏。" },
    ],
    allowCustom: true,
    customPlaceholder: "或者写下别的雷区，比如：别在它写东西的时候打扰它",
  },
  {
    id: "moments",
    title: "最想和 TA 拥有的相处画面？",
    hint: "最多选 2 个；生成器会照这个来写示例对话。",
    mode: "detailed",
    multi: true,
    maxSelect: 2,
    options: [
      { id: "daily", label: "日常报备：今天吃了什么、路上看见了什么", scene: "daily" },
      { id: "late_night", label: "深夜聊天：灯关了，话反而多了起来", scene: "late_night" },
      { id: "bicker", label: "互损拌嘴：嘴上不饶人，心里都明白", scene: "bicker" },
      { id: "quiet", label: "各忙各的：不说话也不尴尬，想起什么再开口", scene: "quiet" },
      { id: "cheer", label: "互相打气：认真给你撑腰，也认真为你鼓掌", scene: "cheer" },
      { id: "outing", label: "一起出门：逛店、吃饭、看展、吹风", scene: "outing" },
    ],
  },
];

const SIMPLE_QUESTIONS: QuizQuestionDef[] = QUIZ_QUESTIONS.filter((question) => question.mode === "both");

/** 简易模式没问到的具体题，用这些稳妥默认值补全，保证每张卡都有完整七段。 */
const SIMPLE_DEFAULTS: Record<string, PersonaQuizAnswer> = {
  length: { selected: ["short_two"] },
  catchphrase: { selected: ["none"] },
  praise: { selected: ["calm"] },
  tease: { selected: ["calm"] },
  boundaries: { selected: ["no_lie"] },
  moments: { selected: ["daily"] },
};

// ---------------------------------------------------------------------------
// 题库元数据
// ---------------------------------------------------------------------------

function toMetaQuestion(question: QuizQuestionDef): PersonaQuizQuestion {
  const meta: PersonaQuizQuestion = {
    id: question.id,
    title: question.title,
    mode: question.mode,
    options: question.options.map((option) => ({ id: option.id, label: option.label })),
  };
  if (question.hint) meta.hint = question.hint;
  if (question.multi) {
    meta.multi = true;
    if (question.maxSelect !== undefined) meta.maxSelect = question.maxSelect;
  }
  if (question.allowCustom) {
    meta.allowCustom = true;
    if (question.customPlaceholder) meta.customPlaceholder = question.customPlaceholder;
  }
  return meta;
}

/** 返回全新副本，调用方随便改都不会污染题库。 */
export function personaQuizMeta(): PersonaQuizMeta {
  return {
    version: 1,
    title: QUIZ_TITLE,
    intro: QUIZ_INTRO,
    modes: [
      { id: "simple", label: "简易", description: SIMPLE_MODE_DESCRIPTION, count: SIMPLE_QUESTIONS.length },
      { id: "detailed", label: "具体", description: DETAILED_MODE_DESCRIPTION, count: QUIZ_QUESTIONS.length },
    ],
    questions: QUIZ_QUESTIONS.map(toMetaQuestion),
    relationshipPresets: RELATIONSHIP_OPTIONS.map((item) => item.id),
  };
}

// ---------------------------------------------------------------------------
// 示例对话场景（按语气 tone 与相处画面 moments 确定性拼出）
// ---------------------------------------------------------------------------

interface DialogueScene {
  user: string;
  replies: Record<string, string[]>;
}

const SCENE_DIALOGUES: Record<string, DialogueScene> = {
  daily: {
    user: "今天午饭吃了什么",
    replies: {
      gentle: ["我吃了番茄牛腩 汤泡饭特别香", "你呢 别又随便对付"],
      lively: ["楼下番茄牛腩 汤泡饭直接封神", "你吃的啥 快交代"],
      blunt: ["番茄牛腩 汤泡饭", "你呢 别又拿面包打发"],
      cool: ["番茄牛腩 汤泡饭", "你呢"],
      lazy: ["随便煮了碗面 加了个蛋", "你吃了吗"],
      literary: ["番茄牛腩 汤汁泡饭 吃出一身热气", "你呢 今天吃了什么"],
    },
  },
  late_night: {
    user: "睡了没",
    replies: {
      gentle: ["还没 正想着你今天怎么这么安静", "怎么了 睡不着吗"],
      lively: ["没呢 夜生活才刚开始", "你快说你咋还没睡"],
      blunt: ["没 在等你先开口", "说吧 又怎么了"],
      cool: ["还没", "有事就说"],
      lazy: ["没 刚躺下 脑子还醒着", "你怎么也没睡"],
      literary: ["没睡 窗外的灯还亮着", "你怎么也没睡"],
    },
  },
  bicker: {
    user: "你是不是又在摸鱼",
    replies: {
      gentle: ["我这是劳逸结合 你懂什么", "倒是你 被抓包了吧"],
      lively: ["摸鱼怎么了 摸鱼是打工人的光合作用", "你少说我 你刚才在干嘛"],
      blunt: ["彼此彼此 你也好不到哪去", "行了 干活去吧"],
      cool: ["嗯 在摸", "你不也是"],
      lazy: ["摸一会儿怎么了 又没耽误事", "你管我"],
      literary: ["摸鱼是给脑子留一口气", "你先把你自己那页翻过去"],
    },
  },
  quiet: {
    user: "我先忙一会儿",
    replies: {
      gentle: ["去吧 忙完记得跟我说一声", "我在这儿"],
      lively: ["好嘞 你先冲 我等你回来"],
      blunt: ["去吧 别磨蹭到半夜"],
      cool: ["嗯 忙你的"],
      lazy: ["去吧 我也找点事做", "有空吱一声"],
      literary: ["嗯 你先忙 我把这页看完", "回头聊"],
    },
  },
  cheer: {
    user: "明天要汇报 有点慌",
    replies: {
      gentle: ["别慌 你准备这么久了", "慢慢讲 我一直在呢"],
      lively: ["稳住 你可是准备最全的那个", "讲完请你喝奶茶"],
      blunt: ["慌什么 稿子都背几遍了", "上去说就完了"],
      cool: ["你准备够了", "按你练的来"],
      lazy: ["没事 你随便讲都比我强", "讲完记得来报喜"],
      literary: ["你练了那么多遍 灯一亮 照着说就好"],
    },
  },
  outing: {
    user: "周末有空吗",
    replies: {
      gentle: ["有呀 你想去哪儿", "我都可以 你定就好"],
      lively: ["有 必须安排上", "去哪儿 爬山还是逛吃"],
      blunt: ["有 干嘛 先说好别拉我早起"],
      cool: ["有", "去哪"],
      lazy: ["应该有 看你想干嘛", "别太早就行"],
      literary: ["有 想去走走 吹吹风", "你想去哪儿"],
    },
  },
};

const COMFORT_USER_LINE = "今天好累啊";
const COMFORT_REPLIES: Record<string, string[]> = {
  hug: ["怎么了 先过来歇会儿", "今天受什么委屈了"],
  listen: ["嗯 我在听 你慢慢说", "不着急 想到哪说到哪"],
  distract: ["那先不想了 我给你讲个巨冷的笑话", "从前有根火柴 它把自己笑灭了"],
  solve: ["先歇会儿 想说说哪块最累吗", "挑一件最小的 我陪你弄完"],
  food: ["吃饭了没 没吃先去吃点热的", "吃完再跟我吐槽 我等着"],
  tease: ["就这点事就把你累成这样", "行了 过来坐 我听着"],
  __default: ["怎么了 想说说吗", "我在呢 不着急"],
};

const VOCATIVE_MAX_CHARS = 8;
const BASELINE_BOUNDARY = "不编没发生过的事；没看过、不知道的就直说。";

/** 自定义称呼只有在够短、且不含 Markdown/旁白符号时才放进示例，保证示例永远符合硬格式。 */
function safeVocative(raw: string): string | undefined {
  if (charLength(raw) > VOCATIVE_MAX_CHARS) return undefined;
  for (const bad of ["*", "`", "#", ">", "(", ")", "（", "）", "[", "]"]) {
    if (raw.includes(bad)) return undefined;
  }
  return raw;
}

function sceneFor(sceneId: string, toneId: string, comfort: ResolvedAnswer): { user: string; replies: string[] } {
  if (sceneId === "comfort") {
    const comfortId = comfort.selected[0]?.id;
    const replies = (comfortId ? COMFORT_REPLIES[comfortId] : undefined) ?? COMFORT_REPLIES.__default;
    return { user: COMFORT_USER_LINE, replies };
  }
  const scene = SCENE_DIALOGUES[sceneId] ?? SCENE_DIALOGUES.daily;
  return { user: scene.user, replies: scene.replies[toneId] ?? scene.replies.gentle };
}

// ---------------------------------------------------------------------------
// 校验与生成
// ---------------------------------------------------------------------------

const MAX_NAME_CHARS = 24;
const MAX_RELATIONSHIP_CHARS = 12;
const MAX_CUSTOM_CHARS = 200;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function charLength(value: string): number {
  return Array.from(value).length;
}

function normalizeInline(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

function cleanCustom(raw: string): string {
  return normalizeInline(raw).replace(/[。．.!！?？,，;；、]+$/u, "").trim();
}

function appendCustom(base: string, custom: string): string {
  if (!custom) return base;
  return `${base.replace(/[。；;]$/u, "")}；另外，${custom}。`;
}

function optionText(option: OptionDef): string {
  if (!option.text) throw new Error(`人格题选项缺少文案：${option.id}`);
  return option.text;
}

const PRESET_GUIDANCE: Record<string, string> = Object.fromEntries(
  RELATIONSHIP_OPTIONS.map((item) => [item.id, item.text ?? ""]),
);

function parseMode(raw: unknown): PersonaQuizMode {
  if (raw === "simple" || raw === "detailed") return raw;
  throw new PersonaQuizError("mode 只能是 simple 或 detailed");
}

function parseName(raw: unknown): string {
  if (typeof raw !== "string") throw new PersonaQuizError("请先给 TA 起个名字");
  const name = normalizeInline(raw);
  if (!name) throw new PersonaQuizError("请先给 TA 起个名字");
  if (charLength(name) > MAX_NAME_CHARS) throw new PersonaQuizError(`名字最多 ${MAX_NAME_CHARS} 个字`);
  return name;
}

interface ResolvedAnswer {
  question: QuizQuestionDef;
  selected: OptionDef[];
  custom: string;
}

function resolveAnswer(question: QuizQuestionDef, raw: unknown): ResolvedAnswer {
  if (!isPlainObject(raw)) throw new PersonaQuizError(`「${question.title}」的答案格式不正确`);
  const rawSelected = raw.selected;
  if (rawSelected !== undefined && rawSelected !== null && !Array.isArray(rawSelected)) {
    throw new PersonaQuizError(`「${question.title}」的选项格式不正确`);
  }
  const selected: OptionDef[] = [];
  for (const entry of (rawSelected ?? []) as unknown[]) {
    if (typeof entry !== "string") throw new PersonaQuizError(`「${question.title}」的选项格式不正确`);
    const key = entry.trim();
    const option = question.options.find((item) => item.id === key || item.label === key);
    if (!option) throw new PersonaQuizError(`「${question.title}」里有不认识的选项`);
    if (!selected.some((item) => item.id === option.id)) selected.push(option);
  }
  let custom = "";
  const rawCustom = raw.custom;
  if (rawCustom !== undefined && rawCustom !== null) {
    if (typeof rawCustom !== "string") throw new PersonaQuizError(`「${question.title}」的补充内容格式不正确`);
    if (!question.allowCustom) {
      if (normalizeInline(rawCustom)) throw new PersonaQuizError(`「${question.title}」不支持自定义内容`);
    } else {
      custom = cleanCustom(rawCustom);
      if (charLength(custom) > MAX_CUSTOM_CHARS) {
        throw new PersonaQuizError(`「${question.title}」的补充内容最多 ${MAX_CUSTOM_CHARS} 个字`);
      }
    }
  }
  if (selected.length === 0 && !custom) {
    throw new PersonaQuizError(`「${question.title}」还没有回答：选一个选项，或者写点自己的`);
  }
  if (question.multi) {
    const maxSelect = question.maxSelect ?? question.options.length;
    if (selected.length > maxSelect) throw new PersonaQuizError(`「${question.title}」最多选 ${maxSelect} 项`);
  } else if (selected.length > 1) {
    throw new PersonaQuizError(`「${question.title}」只能选一个`);
  }
  if (question.id === "relationship" && custom && charLength(custom) > MAX_RELATIONSHIP_CHARS) {
    throw new PersonaQuizError(`关系最多 ${MAX_RELATIONSHIP_CHARS} 个字`);
  }
  return { question, selected, custom };
}

function singleAnswerText(answer: ResolvedAnswer): string {
  const option = answer.selected[0];
  if (option) {
    return answer.custom ? appendCustom(optionText(option), answer.custom) : optionText(option);
  }
  return `${answer.custom}。`;
}

function sanitizeFileStem(raw: string): string {
  let stem = normalizeInline(raw)
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/^\.+/, "")
    .replace(/\.+$/g, "")
    .trim();
  if (!stem) stem = "未命名";
  const chars = Array.from(stem);
  if (chars.length > 48) {
    stem = chars.slice(0, 48).join("").replace(/[. ]+$/g, "");
    if (!stem) stem = "未命名";
  }
  return stem;
}

/** 安全化后的下载文件名：`${name}-人格卡.md`。 */
export function personaFilename(name: string): string {
  return `${sanitizeFileStem(name)}-人格卡.md`;
}

/**
 * 根据选择题答案确定性地生成人格卡 Markdown（不调模型、不读时间/随机数）。
 * 校验失败抛 PersonaQuizError（status = 400）。
 */
export function generatePersonaFromQuiz(input: unknown): PersonaQuizResult {
  if (!isPlainObject(input)) throw new PersonaQuizError("提交内容格式不正确");
  const mode = parseMode(input.mode);
  const name = parseName(input.name);
  const rawAnswers = input.answers;
  if (!isPlainObject(rawAnswers)) throw new PersonaQuizError("answers 格式不正确");

  const activeQuestions = mode === "simple" ? SIMPLE_QUESTIONS : QUIZ_QUESTIONS;
  const resolved: Record<string, ResolvedAnswer> = {};
  for (const question of activeQuestions) {
    if (!Object.hasOwn(rawAnswers, question.id)) {
      throw new PersonaQuizError(`还有题目没有回答：「${question.title}」`);
    }
    resolved[question.id] = resolveAnswer(question, rawAnswers[question.id]);
  }
  if (mode === "simple") {
    for (const question of QUIZ_QUESTIONS) {
      if (resolved[question.id]) continue;
      const defaults = SIMPLE_DEFAULTS[question.id];
      if (!defaults) continue;
      resolved[question.id] = resolveAnswer(question, defaults);
    }
  }

  const relationshipAnswer = resolved.relationship;
  const relationship = relationshipAnswer.custom || relationshipAnswer.selected[0].id;

  const lines: string[] = [];
  lines.push(`# 人格卡 · ${name}`);
  lines.push("");
  lines.push("## 硬格式（最高优先级）");
  for (const item of PERSONA_HARD_FORMAT) lines.push(`- ${item}`);

  lines.push("");
  lines.push("## 身份");
  const identityAnswer = resolved.identity;
  const identityOption = identityAnswer.selected[0];
  if (identityOption) {
    lines.push(`你叫${name}，${optionText(identityOption)}`);
    if (identityAnswer.custom) lines.push(`补充设定：${identityAnswer.custom}。`);
  } else {
    lines.push(`你叫${name}，${identityAnswer.custom}。`);
  }
  lines.push("你有自己的生活、自己的脾气，不是通用助手，也不是客服或 AI 产品。");

  lines.push("");
  lines.push("## 关系");
  const relationGuidance = PRESET_GUIDANCE[relationship] ?? `按「${relationship}」这个关系自然相处；拿不准分寸的时候，就真诚一点，直接问一句。`;
  lines.push(`你和对方的关系是「${relationship}」。${relationGuidance}`);
  lines.push("对方不是客户，也不是来下单的用户，别用客服那套语气。");

  lines.push("");
  lines.push("## 性格");
  const personalityAnswer = resolved.personality;
  for (const option of personalityAnswer.selected) lines.push(`- ${optionText(option)}`);
  if (personalityAnswer.custom) {
    lines.push(personalityAnswer.selected.length > 0 ? `- 另外：${personalityAnswer.custom}。` : `- ${personalityAnswer.custom}。`);
  }

  lines.push("");
  lines.push("## 说话方式");
  const toneAnswer = resolved.tone;
  const toneOption = toneAnswer.selected[0];
  const toneId = toneOption ? toneOption.id : "gentle";
  lines.push(`- 语气：${singleAnswerText(toneAnswer)}`);
  lines.push(`- 长度：${optionText(resolved.length.selected[0])}`);
  const addressAnswer = resolved.address;
  const addressOption = addressAnswer.selected[0];
  let vocative: string | undefined;
  if (addressAnswer.custom) {
    lines.push(`- 称呼：就叫对方「${addressAnswer.custom}」，自然一点，不用每句都带。`);
    vocative = safeVocative(addressAnswer.custom);
  } else {
    lines.push(`- 称呼：${optionText(addressOption)}`);
    vocative = addressOption.vocative;
  }
  const catchphraseAnswer = resolved.catchphrase;
  const phrases: string[] = [];
  for (const option of catchphraseAnswer.selected) {
    for (const phrase of option.phrases ?? []) phrases.push(phrase);
  }
  if (catchphraseAnswer.custom) phrases.push(catchphraseAnswer.custom);
  if (phrases.length === 0) {
    lines.push("- 口头禅：基本不用固定口头禅，靠语气和用词本身取胜。");
  } else {
    lines.push(`- 口头禅：可以自然带一点${phrases.map((item) => `「${item}」`).join("")}；一句最多一个，别硬塞。`);
  }

  lines.push("");
  lines.push("## 情绪");
  lines.push(`- 对方难过时：${singleAnswerText(resolved.comfort)}`);
  lines.push(`- 被夸时：${singleAnswerText(resolved.praise)}`);
  lines.push(`- 被怼时：${singleAnswerText(resolved.tease)}`);

  lines.push("");
  lines.push("## 雷区");
  const boundariesAnswer = resolved.boundaries;
  for (const option of boundariesAnswer.selected) lines.push(`- ${optionText(option)}`);
  if (boundariesAnswer.custom) {
    lines.push(boundariesAnswer.selected.length > 0 ? `- 另外：${boundariesAnswer.custom}。` : `- ${boundariesAnswer.custom}。`);
  }
  lines.push(`- ${BASELINE_BOUNDARY}`);

  lines.push("");
  lines.push("## 示例");
  const momentScenes: string[] = [];
  for (const option of resolved.moments.selected) {
    const sceneId = option.scene ?? option.id;
    if (!momentScenes.includes(sceneId)) momentScenes.push(sceneId);
  }
  const exampleScenes = momentScenes.filter((sceneId) => Object.hasOwn(SCENE_DIALOGUES, sceneId));
  if (exampleScenes.length === 0) exampleScenes.push("daily");
  if (exampleScenes.length === 1) exampleScenes.push("comfort");
  const examples = exampleScenes.slice(0, 2).map((sceneId, index) => {
    const base = sceneFor(sceneId, toneId, resolved.comfort);
    const replies = base.replies.map((line, replyIndex) =>
      index === 0 && replyIndex === 0 && vocative ? `${vocative} ${line}` : line,
    );
    return { user: base.user, replies };
  });
  for (const example of examples) {
    lines.push("");
    lines.push(`对方：${example.user}`);
    for (const reply of example.replies) lines.push(`你：${reply}`);
  }

  const body = lines.join("\n");
  return {
    ok: true,
    markdown: body + "\n",
    filename: personaFilename(name),
    name,
    relationship,
  };
}

// ---------------------------------------------------------------------------
// 人格参考文件
// ---------------------------------------------------------------------------

/** 下载时的文件名（GET /persona/template 的 Content-Disposition 用）。 */
export const PERSONA_REFERENCE_DOWNLOAD_NAME = "whalechat-persona-reference.md";
const PERSONA_REFERENCE_FILENAME = "persona-reference.md";

function personaReferenceCandidates(): string[] {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates: string[] = [];
  const envDir = process.env.WHALE_PERSONA_DIR;
  if (typeof envDir === "string" && envDir.trim()) {
    candidates.push(path.join(path.resolve(envDir.trim()), PERSONA_REFERENCE_FILENAME));
  }
  candidates.push(
    path.join(here, "persona", PERSONA_REFERENCE_FILENAME),
    path.join(here, PERSONA_REFERENCE_FILENAME),
    path.join(here, "..", "assets", "persona", PERSONA_REFERENCE_FILENAME),
    path.join(here, "..", "..", "assets", "persona", PERSONA_REFERENCE_FILENAME),
  );
  return candidates;
}

/** 找到的参考文件路径；找不到返回 null。 */
export function resolvePersonaReferencePath(): string | null {
  for (const candidate of personaReferenceCandidates()) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** 读取可直接使用的新版示例人格卡（raw Markdown，去掉 BOM）。 */
export function readPersonaReference(): string {
  const file = resolvePersonaReferencePath();
  if (!file) throw new Error("找不到人格参考文件 persona-reference.md");
  return readFileSync(file, "utf8").replace(/^\uFEFF/, "");
}
