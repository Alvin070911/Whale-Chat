package com.whalechat.whalechat.protocol

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ConversationV14Test {
    private fun obj(json: String) = Json.parseToJsonElement(json).jsonObject

    @Test
    fun parsesNewConversationFields() {
        val info = ConversationInfo.fromJson(
            obj(
                """
                {
                  "id": "ai:1", "title": "小满", "kind": "ai", "role": "", "updatedAt": 12,
                  "persona": "你叫小满", "language": "ja", "relationship": "恋人",
                  "avatarMediaId": "m_abc", "autoTranslate": false
                }
                """.trimIndent(),
            ),
        )
        assertEquals("小满", info.title)
        assertEquals("你叫小满", info.persona)
        assertEquals("ja", info.language)
        assertEquals("ja", info.effectiveLanguage())
        assertEquals("恋人", info.relationship)
        assertEquals("m_abc", info.avatarMediaId)
        assertFalse(info.autoTranslate)
        assertTrue(info.translationEnabled())
    }

    @Test
    fun oldConversationDefaultsToChineseAndAutoTranslateOn() {
        val info = ConversationInfo.fromJson(obj("""{"id":"chat","title":"聊天","kind":"chat"}"""))
        assertEquals("", info.persona)
        assertEquals("", info.language)
        assertEquals("", info.relationship)
        assertEquals("", info.avatarMediaId)
        assertEquals("zh", info.effectiveLanguage())
        assertTrue(info.autoTranslate)
        assertTrue(info.effectiveAutoTranslate())
        // 主对话不是 AI 对话：翻译关闭
        assertFalse(info.translationEnabled())
        // 审计：旧调用位置仍可只传前三个参数
        val legacy = ConversationInfo("chat", "聊天", "chat")
        assertTrue(legacy.autoTranslate)
    }

    @Test
    fun nullAndInvalidAutoTranslateDefaultToTrue() {
        val withNull = ConversationInfo.fromJson(
            obj("""{"id":"ai:1","title":"A","kind":"ai","autoTranslate":null}"""),
        )
        assertTrue(withNull.autoTranslate)
        val withFalse = ConversationInfo.fromJson(
            obj("""{"id":"ai:1","title":"A","kind":"ai","autoTranslate":false}"""),
        )
        assertFalse(withFalse.autoTranslate)
    }

    @Test
    fun languageWhitelistAndNames() {
        val codes = ConversationLanguages.all.map { it.code }
        assertEquals(listOf("zh", "ja", "en", "ko", "fr", "de", "es", "ru"), codes)
        assertEquals("zh", ConversationLanguages.normalize(null))
        assertEquals("zh", ConversationLanguages.normalize(""))
        assertEquals("zh", ConversationLanguages.normalize("jp"))
        assertEquals("ja", ConversationLanguages.normalize(" ja "))
        assertEquals("日本語", ConversationLanguages.native("ja"))
        assertEquals("日语", ConversationLanguages.name("ja"))
        assertEquals("English", ConversationLanguages.native("en"))
        assertEquals("英语", ConversationLanguages.name("en"))
        assertEquals("中文", ConversationLanguages.name("unknown"))
        assertEquals(listOf("朋友", "同学", "恋人", "家人", "同事", "搭档", "主人"), RELATIONSHIP_PRESETS)
        assertEquals(12, RELATIONSHIP_MAX)
        assertEquals(20000, PERSONA_MAX)
    }

    @Test
    fun draftNormalizesLimitsAndLanguage() {
        val draft = ConversationDraft(
            title = "   ",
            role = "  短设定  ",
            persona = "x".repeat(PERSONA_MAX + 5),
            language = "jp",
            relationship = "  一二三四五六七八九十十一十二十三  ",
            avatarMediaId = "  m_1  ",
            autoTranslate = false,
        ).normalized()
        assertEquals("AI 会话", draft.title)
        assertEquals("短设定", draft.role)
        assertEquals(PERSONA_MAX, draft.persona.length)
        assertEquals("zh", draft.language)
        assertEquals(12, draft.relationship.length)
        assertEquals("一二三四五六七八九十十一", draft.relationship)
        assertEquals("m_1", draft.avatarMediaId)
        assertFalse(draft.autoTranslate)
    }

    @Test
    fun createPayloadCarriesAllV14Fields() {
        val payload = ConversationDraft(
            title = " 小满 ",
            persona = "人格卡正文",
            language = "ja",
            relationship = "恋人",
            avatarMediaId = "m_avatar",
            autoTranslate = false,
        ).createPayload()
        assertEquals("ai", payload["kind"]?.jsonPrimitive?.contentOrNull)
        assertEquals("小满", payload["title"]?.jsonPrimitive?.contentOrNull)
        assertEquals("", payload["role"]?.jsonPrimitive?.contentOrNull)
        assertEquals("人格卡正文", payload["persona"]?.jsonPrimitive?.contentOrNull)
        assertEquals("ja", payload["language"]?.jsonPrimitive?.contentOrNull)
        assertEquals("恋人", payload["relationship"]?.jsonPrimitive?.contentOrNull)
        assertEquals("m_avatar", payload["avatarMediaId"]?.jsonPrimitive?.contentOrNull)
        assertEquals(false, payload["autoTranslate"]?.jsonPrimitive?.booleanOrNull)
        assertNull(payload["id"])
    }

    @Test
    fun updatePayloadSendsIdAndEmptyStringsForClearing() {
        val payload = ConversationDraft(
            title = "小满",
            language = "en",
            persona = "",
            relationship = "",
            avatarMediaId = "",
            autoTranslate = true,
        ).updatePayload("ai:9")
        assertEquals("ai:9", payload["id"]?.jsonPrimitive?.contentOrNull)
        assertEquals("en", payload["language"]?.jsonPrimitive?.contentOrNull)
        assertEquals("", payload["persona"]?.jsonPrimitive?.contentOrNull)
        assertEquals("", payload["relationship"]?.jsonPrimitive?.contentOrNull)
        assertEquals("", payload["avatarMediaId"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, payload["autoTranslate"]?.jsonPrimitive?.booleanOrNull)
    }

    @Test
    fun autoTranslatePatchIsPartial() {
        val payload = autoTranslatePatch("ai:1", false)
        assertEquals(setOf("id", "autoTranslate"), payload.keys)
        assertEquals("ai:1", payload["id"]?.jsonPrimitive?.contentOrNull)
        assertEquals(false, payload["autoTranslate"]?.jsonPrimitive?.booleanOrNull)
    }

    @Test
    fun draftRoundTripsFromConversation() {
        val info = ConversationInfo(
            id = "ai:1", title = "小满", kind = "ai",
            persona = "P", language = "ko", relationship = "朋友", avatarMediaId = "m", autoTranslate = false,
        )
        val draft = ConversationDraft.from(info)
        assertEquals("小满", draft.title)
        assertEquals("P", draft.persona)
        assertEquals("ko", draft.language)
        assertEquals("朋友", draft.relationship)
        assertEquals("m", draft.avatarMediaId)
        assertFalse(draft.autoTranslate)
    }

    @Test
    fun changedLanguagesOnlyForExistingConversations() {
        val previous = listOf(
            ConversationInfo("ai:a", "A", "ai", language = "ja"),
            ConversationInfo("ai:b", "B", "ai", language = "zh"),
            ConversationInfo("ai:c", "C", "ai", language = ""),
        )
        val next = listOf(
            ConversationInfo("ai:a", "A", "ai", language = "ja"),
            ConversationInfo("ai:b", "B", "ai", language = "en"),
            ConversationInfo("ai:c", "C", "ai", language = "zh"),
            ConversationInfo("ai:d", "D", "ai", language = "ja"),
        )
        assertEquals(setOf("ai:b"), changedConversationLanguages(previous, next))
    }

    @Test
    fun manualTranslateOfferedOnlyForNonChineseAiTextMessages() {
        val ja = ConversationInfo("ai:1", "小满", "ai", language = "ja")
        val zh = ConversationInfo("ai:2", "小满", "ai", language = "zh")
        val main = ConversationInfo("chat", "聊天", "chat", language = "ja")
        val aiText = ChatMessage.text("ai:1", "こんにちは", "dsh")
        val myText = ChatMessage.text("ai:1", "你好", "mobile")
        val longText = ChatMessage.text("ai:1", "あ".repeat(4001), "dsh")
        val blank = ChatMessage.text("ai:1", "   ", "dsh")
        val image = ChatMessage.media("ai:1", "image", "m1", "a.jpg", 1, "image/jpeg")
        val system = ChatMessage.text("ai:1", "系统", "system")
        assertTrue(canTranslateMessage(ja, aiText))
        assertTrue(canTranslateMessage(ja, myText))
        assertFalse(canTranslateMessage(zh, aiText))
        assertFalse(canTranslateMessage(main, aiText))
        assertFalse(canTranslateMessage(null, aiText))
        assertFalse(canTranslateMessage(ja, longText))
        assertFalse(canTranslateMessage(ja, blank))
        assertFalse(canTranslateMessage(ja, image))
        assertFalse(canTranslateMessage(ja, system))
    }

    @Test
    fun translationLabelsAndTargets() {
        assertEquals("译文 · 中文", translationLabel(mine = false, lang = "zh", conversationLanguage = "ja"))
        assertEquals("译文 · 中文", translationLabel(mine = false, lang = "", conversationLanguage = "ja"))
        assertEquals("译文 · 日语（仅你可见）", translationLabel(mine = true, lang = "ja", conversationLanguage = "ja"))
        assertEquals("译文 · 英语（仅你可见）", translationLabel(mine = true, lang = "", conversationLanguage = "en"))
        assertEquals("zh", translationTarget(mine = false, conversationLanguage = "ja"))
        assertEquals("ja", translationTarget(mine = true, conversationLanguage = "ja"))
        assertEquals("zh", translationTarget(mine = true, conversationLanguage = "bad"))
    }
}
