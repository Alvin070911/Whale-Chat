package com.whalechat.whalechat.protocol

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TranslationModelsTest {
    private fun obj(json: String) = Json.parseToJsonElement(json).jsonObject

    @Test
    fun parsesTranslationsPayload() {
        val list = parseTranslationsPayload(
            obj(
                """
                {
                  "translations": [
                    {"messageId": "m1", "chatId": "ai:1", "lang": "zh", "text": "你好", "sourceLang": "ja", "createdAt": 123},
                    {"messageId": "m2", "chatId": "ai:1", "lang": "zh", "text": ""},
                    {"chatId": "ai:1", "lang": "zh", "text": "缺 id"}
                  ]
                }
                """.trimIndent(),
            ),
        )
        assertEquals(1, list.size)
        val info = list[0]
        assertEquals("m1", info.messageId)
        assertEquals("ai:1", info.chatId)
        assertTrue(info.isReady)
        assertEquals("zh", info.lang)
        assertEquals("你好", info.text)
        assertEquals("ja", info.sourceLang)
        assertEquals(123L, info.createdAt)
        assertTrue(parseTranslationsPayload(obj("{}")).isEmpty())
    }

    @Test
    fun parsesWsTranslationFrames() {
        val ready = parseTranslationFrame(
            Frame(
                "translation", null,
                obj("""{"chatId":"ai:1","messageId":"m1","status":"ready","lang":"zh","text":"你好","sourceLang":"ja","createdAt":99}"""),
            ),
        )
        assertNotNull(ready)
        assertEquals("ready", ready!!.status)
        assertEquals("m1", ready.messageId)
        assertEquals("ai:1", ready.chatId)
        assertEquals("你好", ready.text)
        assertEquals(99L, ready.createdAt)
        val pending = parseTranslationFrame(
            Frame("translation", null, obj("""{"chatId":"ai:1","messageId":"m2","status":"pending"}""")),
        )!!
        assertTrue(pending.isPending)
        assertEquals("", pending.lang)
        val error = parseTranslationFrame(
            Frame("translation", null, obj("""{"chatId":"ai:1","messageId":"m3","status":"error","error":"翻译超时"}""")),
        )!!
        assertTrue(error.isError)
        assertEquals("翻译超时", error.error)
        val removed = parseTranslationFrame(
            Frame("translation", null, obj("""{"chatId":"ai:1","messageId":"m1","status":"removed"}""")),
        )!!
        assertEquals("removed", removed.status)
        // 非法帧安全忽略
        assertNull(parseTranslationFrame(Frame("translation", null, obj("""{"chatId":"ai:1","status":"ready"}"""))))
        assertNull(parseTranslationFrame(Frame("translation", null, obj("""{"chatId":"ai:1","messageId":"m1","status":"weird"}"""))))
    }

    @Test
    fun appliesPendingReadyErrorRemovedTransitions() {
        var map = emptyMap<String, TranslationInfo>()
        // 乐观 pending
        map = applyTranslationUpdate(
            map,
            TranslationInfo("m1", "ai:1", status = "pending", lang = "zh"),
        )
        assertTrue(map["m1"]!!.isPending)
        // ready 帧没带 lang：沿用 pending 时的 lang
        map = applyTranslationUpdate(
            map,
            TranslationInfo("m1", "ai:1", status = "ready", text = "你好"),
        )
        assertEquals("zh", map["m1"]!!.lang)
        assertEquals("你好", map["m1"]!!.text)
        assertTrue(map["m1"]!!.isReady)
        // 重新翻译：pending 清掉旧译文，保留 lang
        map = applyTranslationUpdate(map, TranslationInfo("m1", "ai:1", status = "pending"))
        assertTrue(map["m1"]!!.isPending)
        assertEquals("", map["m1"]!!.text)
        assertEquals("zh", map["m1"]!!.lang)
        // 失败 → error
        map = applyTranslationUpdate(map, TranslationInfo("m1", "ai:1", status = "error", error = "超时"))
        assertTrue(map["m1"]!!.isError)
        assertEquals("超时", map["m1"]!!.error)
        assertEquals("zh", map["m1"]!!.lang)
        // 编辑 / 删除 → removed 直接从表里删掉
        map = applyTranslationUpdate(
            map + ("m2" to TranslationInfo("m2", "ai:1", status = "ready", text = "在")),
            TranslationInfo("m1", "ai:1", status = "removed"),
        )
        assertNull(map["m1"])
        assertNotNull(map["m2"])
        // 未知状态不改表
        val before = map
        assertEquals(before, applyTranslationUpdate(map, TranslationInfo("m2", "ai:1", status = "weird")))
    }

    @Test
    fun mergesFetchedTranslationsForAllChatsKeepingPending() {
        val current = mapOf(
            "m1" to TranslationInfo("m1", "ai:1", status = "ready", lang = "zh", text = "旧译文"),
            "m2" to TranslationInfo("m2", "ai:1", status = "ready", lang = "zh", text = "将被移除"),
            "m3" to TranslationInfo("m3", "ai:2", status = "pending", lang = "zh"),
        )
        val fetched = listOf(
            TranslationInfo("m1", "ai:1", status = "ready", lang = "zh", text = "新译文"),
            TranslationInfo("m4", "ai:2", status = "ready", lang = "zh", text = "新增"),
        )
        val merged = mergeFetchedTranslations(current, chatId = null, fetched = fetched)
        assertEquals("新译文", merged["m1"]!!.text)
        assertNull(merged["m2"])
        // pending 保留，等 WS 帧收尾
        assertTrue(merged["m3"]!!.isPending)
        assertEquals("新增", merged["m4"]!!.text)
        // dropPending 时全量刷新会丢掉未完成的 pending
        val dropped = mergeFetchedTranslations(current, chatId = null, fetched = fetched, keepPending = false)
        assertNull(dropped["m3"])
    }

    @Test
    fun scopedRefreshOnlyReplacesThatChat() {
        val current = mapOf(
            "m1" to TranslationInfo("m1", "ai:1", status = "ready", lang = "zh", text = "旧"),
            "m2" to TranslationInfo("m2", "ai:1", status = "pending", lang = "zh"),
            "m3" to TranslationInfo("m3", "ai:2", status = "ready", lang = "zh", text = "别动"),
        )
        val fetched = listOf(TranslationInfo("m1", "ai:1", status = "ready", lang = "zh", text = "新"))
        val keptPending = mergeFetchedTranslations(current, chatId = "ai:1", fetched = fetched)
        assertEquals("新", keptPending["m1"]!!.text)
        assertTrue(keptPending["m2"]!!.isPending)
        assertEquals("别动", keptPending["m3"]!!.text)
        // 语言变更（dropPending=true）：该会话的旧译文 + pending 都清掉，不影响别的会话
        val changed = mergeFetchedTranslations(current, chatId = "ai:1", fetched = emptyList(), keepPending = false)
        assertNull(changed["m1"])
        assertNull(changed["m2"])
        assertEquals("别动", changed["m3"]!!.text)
    }

    @Test
    fun removesTranslationsOnMessageAndConversationDelete() {
        val current = mapOf(
            "m1" to TranslationInfo("m1", "ai:1", status = "ready", text = "a"),
            "m2" to TranslationInfo("m2", "ai:1", status = "ready", text = "b"),
            "m3" to TranslationInfo("m3", "ai:2", status = "ready", text = "c"),
        )
        val removed = removeTranslations(current, listOf("m1", "unknown"))
        assertEquals(setOf("m2", "m3"), removed.keys)
        val byChat = removeTranslationsForChat(current, "ai:1")
        assertEquals(setOf("m3"), byChat.keys)
        assertEquals(current, removeTranslations(current, emptyList()))
    }
}
