import type { WhaleMessage } from "@whale/protocol";

/** v1.4 对话翻译：目标语言规则（主机核心，纯函数，便于单测与插件契约对齐）。 */

export const SUPPORTED_LANGUAGE_CODES = ["zh", "ja", "en", "ko", "fr", "de", "es", "ru"] as const;

export const LANGUAGE_NAMES: Record<string, string> = {
  zh: "中文",
  ja: "日语",
  en: "英语",
  ko: "韩语",
  fr: "法语",
  de: "德语",
  es: "西班牙语",
  ru: "俄语",
};

/** 单条待译原文上限（字符）。超长不自动翻，手动返回明确错误。 */
export const TRANSLATION_MAX_CHARS = 4000;

export function normalizeConversationLanguage(raw: unknown): string {
  const code = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return (SUPPORTED_LANGUAGE_CODES as readonly string[]).includes(code) ? code : "zh";
}

export function languageDisplayName(code: string | null | undefined): string {
  return LANGUAGE_NAMES[String(code ?? "").trim().toLowerCase()] ?? "中文";
}

export interface TranslationChatLike {
  kind?: string;
  language?: string;
  autoTranslate?: boolean;
}

export interface TranslationMessageLike {
  sender?: string;
  payload?: { type?: string; text?: string };
}

const KANA = /[\u3040-\u30ff\u31f0-\u31ff]/u;
const HANGUL = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/u;
const HAN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/gu;
const LATIN = /[A-Za-z]/g;

/** 近似判断一段文字是否以中文为主：有汉字、无假名/谚文，且汉字数 ≥ 拉丁字母数。 */
export function isPredominantlyChinese(text: string): boolean {
  const raw = String(text ?? "");
  if (!raw.trim()) return false;
  if (KANA.test(raw) || HANGUL.test(raw)) return false;
  const han = (raw.match(HAN) ?? []).length;
  const latin = (raw.match(LATIN) ?? []).length;
  return han > 0 && han >= latin;
}

/** 纯数字/表情/标点等没有可翻译文字的消息不翻。 */
export function hasTranslatableText(text: string): boolean {
  return /\p{L}/u.test(String(text ?? ""));
}

/** 自动翻译是否开启：只对非中文 AI 对话；autoTranslate 缺省视为开。 */
export function autoTranslationEnabled(chat: TranslationChatLike | null | undefined): boolean {
  if (!chat || chat.kind !== "ai") return false;
  return normalizeConversationLanguage(chat.language) !== "zh" && chat.autoTranslate !== false;
}

/**
 * 这条消息应该翻成什么语言？返回 null 表示不需要翻（非 AI 对话 / 中文 AI 对话 / 非文字 / 空 / 纯符号 / 已经中文的 AI 回复）。
 * - 对方（dsh）消息：外语 → 中文；中文回复不翻。
 * - 我的消息：中文 → 对方语言；外语 → 中文。
 * 注意：超长（> TRANSLATION_MAX_CHARS）这里也返回 null；手动请求上层会给出明确错误。
 */
export function translationTargetFor(
  message: TranslationMessageLike | WhaleMessage,
  chat: TranslationChatLike | null | undefined,
): string | null {
  if (!chat || chat.kind !== "ai") return null;
  const language = normalizeConversationLanguage(chat.language);
  if (language === "zh") return null;
  const payload = (message as TranslationMessageLike).payload;
  if (!payload || payload.type !== "text") return null;
  const raw = String(payload.text ?? "");
  const text = raw.trim();
  if (!text || text.length > TRANSLATION_MAX_CHARS) return null;
  if (!hasTranslatableText(text)) return null;
  if ((message as TranslationMessageLike).sender === "dsh") {
    return isPredominantlyChinese(text) ? null : "zh";
  }
  return isPredominantlyChinese(raw) ? language : "zh";
}

export function languageRuleLine(languageRaw: unknown): string {
  const code = normalizeConversationLanguage(languageRaw);
  if (code === "zh") return "";
  const name = languageDisplayName(code);
  return "【语言】对方使用语言是" + name + "。请始终用自然的" + name + "回复主人；翻译由系统单独显示，不要自己重复原文或附译文。";
}
