/** 对话设置里「对方使用语言」与关系预设：桌面 UI 共用。代码与主机/插件白名单一致。 */

export interface ConversationLanguageOption {
  code: string;
  /** 下拉里显示的名字 */
  label: string;
  /** 中文名（译文标签/提示用） */
  name: string;
}

export const CONVERSATION_LANGUAGES: ConversationLanguageOption[] = [
  { code: "zh", label: "中文", name: "中文" },
  { code: "ja", label: "日本語（日语）", name: "日语" },
  { code: "en", label: "English（英语）", name: "英语" },
  { code: "ko", label: "한국어（韩语）", name: "韩语" },
  { code: "fr", label: "Français（法语）", name: "法语" },
  { code: "de", label: "Deutsch（德语）", name: "德语" },
  { code: "es", label: "Español（西班牙语）", name: "西班牙语" },
  { code: "ru", label: "Русский（俄语）", name: "俄语" },
];

export const RELATIONSHIP_PRESETS = ["朋友", "同学", "恋人", "家人", "同事", "搭档", "主人"];
export const RELATIONSHIP_MAX = 12;
export const PERSONA_MAX = 20000;

/** 旧会话 / 空值统一按中文处理。 */
export function conversationLanguage(conversation: { language?: string } | null | undefined): string {
  const code = String(conversation?.language ?? "").trim();
  return CONVERSATION_LANGUAGES.some((item) => item.code === code) ? code : "zh";
}

export function languageName(code: string | null | undefined): string {
  return CONVERSATION_LANGUAGES.find((item) => item.code === code)?.name ?? "中文";
}

export function languageLabel(code: string | null | undefined): string {
  return CONVERSATION_LANGUAGES.find((item) => item.code === code)?.label ?? "中文";
}

/** 自动翻译是否默认开启（缺省 true，仅非中文生效）。 */
export function autoTranslateOn(conversation: { autoTranslate?: boolean } | null | undefined): boolean {
  return conversation?.autoTranslate !== false;
}

/** 关系标签：trim 后空字符串 = 不显示。 */
export function relationshipLabel(conversation: { relationship?: string } | null | undefined): string {
  return String(conversation?.relationship ?? "").trim();
}

/** AI 会话且对方使用语言不是中文（旧会话缺省按中文，不翻译）。 */
export function isForeignAIConversation(
  conversation: { kind?: string; language?: string } | null | undefined,
): boolean {
  if (!conversation || conversation.kind !== "ai") return false;
  return conversationLanguage(conversation) !== "zh";
}

/** 与主机一致的单条待译原文上限。 */
export const TRANSLATION_MAX_CHARS = 4000;

/** 右键菜单能否手动翻译这条消息：仅非中文 AI 对话里的文字消息（有文本且不超长）。 */
export function canTranslateMessage(
  conversation: { kind?: string; language?: string } | null | undefined,
  message: { type?: string; payload?: { type?: string; text?: string } } | null | undefined,
): boolean {
  if (!isForeignAIConversation(conversation)) return false;
  if (!message) return false;
  if (message.type !== "text") return false;
  const text = String(message.payload?.text ?? "").trim();
  return text.length > 0 && text.length <= TRANSLATION_MAX_CHARS;
}

/**
 * 气泡下方的译文标签：
 * - AI 消息：译文 · 中文（按 host 给的目标语言）
 * - 我的消息：译文 · <对方语言>（仅你可见）；若 host 判定我的外语消息译成中文，则显示 中文
 */
export function translationLabel(
  message: { sender?: string },
  conversation: { language?: string } | null | undefined,
  lang?: string | null,
): string {
  if (message.sender === "dsh") return "译文 · " + languageName(lang || "zh");
  return "译文 · " + languageName(lang || conversationLanguage(conversation)) + "（仅你可见）";
}
