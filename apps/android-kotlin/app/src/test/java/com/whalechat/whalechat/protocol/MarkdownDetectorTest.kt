package com.whalechat.whalechat.protocol

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Test

/** 与桌面 TS / 主机 TS / 插件 JS 共用同一份测试向量（test resources 里的 JSON）。 */
class MarkdownDetectorTest {
    @Test
    fun sharedVectorsMatchDesktopHostAndPlugin() {
        val stream = javaClass.classLoader?.getResourceAsStream("markdown-detection-vectors.json")
            ?: error("缺少共用测试向量 markdown-detection-vectors.json")
        val text = stream.bufferedReader(Charsets.UTF_8).use { it.readText() }
        val cases = Json.parseToJsonElement(text).jsonObject["cases"]!!.jsonArray
        var checked = 0
        for (element in cases) {
            val item = element.jsonObject
            val name = item["name"]!!.jsonPrimitive.content
            val input = item["text"]!!.jsonPrimitive.content
            val expected = item["expected"]!!.jsonPrimitive.boolean
            assertEquals("向量「" + name + "」：" + input, expected, looksLikeMarkdown(input))
            checked += 1
        }
        assertEquals(33, checked)
    }
}
