package com.whalechat.whalechat.protocol

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

/** 对话设置：对方使用语言 / 关系预设 / 提交 payload（与 host、协议 v1.4 对齐）。 */
data class ConversationLanguageOption(val code: String, val native: String, val name: String)

object ConversationLanguages {
    const val DEFAULT = "zh"

    val all: List<ConversationLanguageOption> = listOf(
        ConversationLanguageOption("zh", "中文", "中文"),
        ConversationLanguageOption("ja", "日本語", "日语"),
        ConversationLanguageOption("en", "English", "英语"),
        ConversationLanguageOption("ko", "한국어", "韩语"),
        ConversationLanguageOption("fr", "Français", "法语"),
        ConversationLanguageOption("de", "Deutsch", "德语"),
        ConversationLanguageOption("es", "Español", "西班牙语"),
        ConversationLanguageOption("ru", "Русский", "俄语"),
    )

    /** 白名单归一化：非法/空一律回中文。 */
    fun normalize(code: String?): String {
        val value = code?.trim() ?: ""
        return if (all.any { it.code == value }) value else DEFAULT
    }

    /** 选项里显示的名字（本国语言写法）。 */
    fun native(code: String?): String = all.firstOrNull { it.code == normalize(code) }?.native ?: "中文"

    /** 中文名（译文标签 / 提示用）。 */
    fun name(code: String?): String = all.firstOrNull { it.code == normalize(code) }?.name ?: "中文"
}

val RELATIONSHIP_PRESETS: List<String> = listOf("朋友", "同学", "恋人", "家人", "同事", "搭档", "主人")
const val RELATIONSHIP_MAX = 12
const val PERSONA_MAX = 20000

fun ConversationInfo.effectiveLanguage(): String = ConversationLanguages.normalize(language)

/** 自动翻译缺省视为开；仅非中文 AI 对话生效。 */
fun ConversationInfo.effectiveAutoTranslate(): Boolean = autoTranslate

/** 只有非中文 AI 对话才有译文 / 翻译入口。 */
fun ConversationInfo.translationEnabled(): Boolean =
    kind == "ai" && effectiveLanguage() != ConversationLanguages.DEFAULT

/** 非中文 AI 对话里的文字消息才提供手动翻译（text、非空、trim ≤ 4000）。 */
fun canTranslateMessage(conversation: ConversationInfo?, message: ChatMessage): Boolean {
    if (conversation == null || !conversation.translationEnabled()) return false
    if (message.type != "text" || message.sender == "system") return false
    val body = message.text().trim()
    return body.isNotEmpty() && body.length <= 4000
}

/** 译文目标语言（与 host 规则一致：AI → 中文；我 → 对方语言）。 */
fun translationTarget(mine: Boolean, conversationLanguage: String?): String =
    if (mine) ConversationLanguages.normalize(conversationLanguage) else "zh"

/** 译文标签：AI → 「译文 · 中文」；我 → 「译文 · <对方语言>（仅你可见）」。 */
fun translationLabel(mine: Boolean, lang: String?, conversationLanguage: String?): String {
    if (mine) {
        val target = lang?.takeIf { it.isNotBlank() } ?: ConversationLanguages.normalize(conversationLanguage)
        return "译文 · " + ConversationLanguages.name(target) + "（仅你可见）"
    }
    return "译文 · " + ConversationLanguages.name(lang?.takeIf { it.isNotBlank() } ?: "zh")
}

/** 语言发生变化的会话（用于刷新译文）：新增的会话不算。 */
fun changedConversationLanguages(previous: List<ConversationInfo>, next: List<ConversationInfo>): Set<String> {
    val before = previous.associateBy { it.id }
    return next.mapNotNull { item ->
        val old = before[item.id] ?: return@mapNotNull null
        if (old.effectiveLanguage() != item.effectiveLanguage()) item.id else null
    }.toSet()
}

/** 新建 / 编辑 AI 会话时提交的字段（新建弹窗与「对话设置」共用）。 */
data class ConversationDraft(
    val title: String = "",
    val role: String = "",
    val persona: String = "",
    val language: String = ConversationLanguages.DEFAULT,
    val relationship: String = "",
    val avatarMediaId: String = "",
    val autoTranslate: Boolean = true,
) {
    /** 归一化：名字空回退、语言白名单、关系 trim 后 ≤12 字、人格 ≤20000 字。 */
    fun normalized(): ConversationDraft = copy(
        title = title.trim().ifEmpty { "AI 会话" },
        role = role.trim(),
        persona = persona.take(PERSONA_MAX),
        language = ConversationLanguages.normalize(language),
        relationship = relationship.trim().take(RELATIONSHIP_MAX),
        avatarMediaId = avatarMediaId.trim(),
        autoTranslate = autoTranslate,
    )

    /** space `conversation.create` 的 payload。 */
    fun createPayload(): JsonObject {
        val clean = normalized()
        return buildJsonObject {
            put("kind", JsonPrimitive("ai"))
            put("title", JsonPrimitive(clean.title))
            put("role", JsonPrimitive(clean.role))
            put("persona", JsonPrimitive(clean.persona))
            put("language", JsonPrimitive(clean.language))
            put("relationship", JsonPrimitive(clean.relationship))
            put("avatarMediaId", JsonPrimitive(clean.avatarMediaId))
            put("autoTranslate", JsonPrimitive(clean.autoTranslate))
        }
    }

    /** space `conversation.update` 的 payload（显式全量字段：空串用于清空 persona/relationship/avatarMediaId）。 */
    fun updatePayload(id: String): JsonObject {
        val clean = normalized()
        return buildJsonObject {
            put("id", JsonPrimitive(id))
            put("title", JsonPrimitive(clean.title))
            put("role", JsonPrimitive(clean.role))
            put("persona", JsonPrimitive(clean.persona))
            put("language", JsonPrimitive(clean.language))
            put("relationship", JsonPrimitive(clean.relationship))
            put("avatarMediaId", JsonPrimitive(clean.avatarMediaId))
            put("autoTranslate", JsonPrimitive(clean.autoTranslate))
        }
    }

    companion object {
        fun from(info: ConversationInfo): ConversationDraft = ConversationDraft(
            title = info.title,
            role = info.role,
            persona = info.persona,
            language = info.effectiveLanguage(),
            relationship = info.relationship,
            avatarMediaId = info.avatarMediaId,
            autoTranslate = info.autoTranslate,
        )
    }
}

/** 只切自动翻译开关（长按菜单快捷开关）：部分更新，不动其它字段。 */
fun autoTranslatePatch(id: String, enabled: Boolean): JsonObject = buildJsonObject {
    put("id", JsonPrimitive(id))
    put("autoTranslate", JsonPrimitive(enabled))
}
