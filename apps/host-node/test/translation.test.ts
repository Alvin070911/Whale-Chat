import { describe, expect, it } from "vitest";
import {
  autoTranslationEnabled,
  hasTranslatableText,
  isPredominantlyChinese,
  languageRuleLine,
  normalizeConversationLanguage,
  translationTargetFor,
} from "../src/translation.js";

const chat = (language: string, autoTranslate = true) => ({ kind: "ai", language, autoTranslate });
const text = (sender: string, body: string) => ({ sender, payload: { type: "text", text: body } });

describe("对话翻译目标规则", () => {
  it("语言归一化：白名单内保留，非法回中文", () => {
    expect(normalizeConversationLanguage("ja")).toBe("ja");
    expect(normalizeConversationLanguage(" EN ")).toBe("en");
    expect(normalizeConversationLanguage("xx")).toBe("zh");
    expect(normalizeConversationLanguage(undefined)).toBe("zh");
  });

  it("中文判定：汉字为主 vs 假名/英文/纯符号", () => {
    expect(isPredominantlyChinese("今天好累")).toBe(true);
    expect(isPredominantlyChinese("ok 收到")).toBe(true);
    expect(isPredominantlyChinese("今日は疲れた")).toBe(false);
    expect(isPredominantlyChinese("I am tired")).toBe(false);
    expect(isPredominantlyChinese("안녕")).toBe(false);
    expect(isPredominantlyChinese("123 😀")).toBe(false);
    expect(hasTranslatableText("123 😀")).toBe(false);
    expect(hasTranslatableText("今日は")).toBe(true);
  });

  it("我的消息：中文→对方语言，外语→中文", () => {
    expect(translationTargetFor(text("pc", "今天好累"), chat("ja"))).toBe("ja");
    expect(translationTargetFor(text("pc", "今日は疲れた"), chat("ja"))).toBe("zh");
    expect(translationTargetFor(text("mobile", "今天好累"), chat("en"))).toBe("en");
    expect(translationTargetFor(text("mobile", "I am tired"), chat("ja"))).toBe("zh");
    expect(translationTargetFor(text("pc", "hello 你好"), chat("ja"))).toBe("zh");
  });

  it("AI 的消息：外语→中文；中文 AI 回复不翻", () => {
    expect(translationTargetFor(text("dsh", "お疲れさま"), chat("ja"))).toBe("zh");
    expect(translationTargetFor(text("dsh", "Good night"), chat("ja"))).toBe("zh");
    expect(translationTargetFor(text("dsh", "辛苦啦"), chat("ja"))).toBeNull();
    expect(translationTargetFor(text("pc", "今天好累"), chat("zh"))).toBeNull();
    expect(translationTargetFor({ sender: "pc", payload: { type: "image" } }, chat("ja"))).toBeNull();
    expect(translationTargetFor(text("pc", "123 😀"), chat("ja"))).toBeNull();
    expect(translationTargetFor(text("pc", "x".repeat(4001)), chat("ja"))).toBeNull();
  });

  it("自动翻译只对非中文 AI 对话且开关未关", () => {
    expect(autoTranslationEnabled(chat("ja"))).toBe(true);
    expect(autoTranslationEnabled(chat("ja", false))).toBe(false);
    expect(autoTranslationEnabled(chat("zh"))).toBe(false);
    expect(autoTranslationEnabled({ kind: "chat", language: "ja", autoTranslate: true })).toBe(false);
    expect(autoTranslationEnabled(null)).toBe(false);
  });

  it("语言提示：中文不注入，外语带语种名", () => {
    expect(languageRuleLine("zh")).toBe("");
    const line = languageRuleLine("ja");
    expect(line).toContain("日语");
    expect(line).toContain("始终用自然的日语回复");
    expect(line).toContain("翻译由系统单独显示");
    expect(languageRuleLine("en")).toContain("英语");
  });
});
